// The Archil host: a Linux sandbox on Archil's persistent sandboxes, microVMs that keep their disk through a stop and
// their memory through a pause, every call through Archil's JS SDK (the `disk` package, this package's optional
// dependency), of which it names only the slice it calls. Every computer starts from our box image, a public OCI ref
// (box-image.ts boxImageRef). The run's folder is the shared Archil mount (mount kind "archil", mount-archil.ts): the
// image's root helper mounts the run's folder with the run's own minted token, given on its stdin. Archil's own native
// mount is never used: its client's token, root-readable in the box, reaches the disk's other folders (live, 12-01).
//
// Every process the adapter runs (computerd's upload, install and start, the stdio bridge) goes through the sandbox's
// process API, no PTY: stdout and stderr apart, stdin as bytes, the exit code, a kill. Its argv is passed in env, never
// quoted into the command. Sources, from disk@1.15.1: S = dist/src-*.mjs (the SDK's code), T = dist/archil-*.d.mts
// (its types and docs).
//
// Live (12-03, aws-us-east-1): processes run as root; label values are 1 to 63 of letters, digits and ._- (so they are
// packed); the sandbox id is the wire's sandbox_id.
import { boxImageRef } from "./box-image.js";
import { ARCHIL } from "./descriptors/archil.js";
import { type HostCall, HostError, type HostFacts, type Machine, type MachineHost, type MachineProcess, type MachineRequest } from "./host.js";
import { HostedProvider, type HostedOptions, hostedDaemonPath } from "./hosted/provider.js";
import { readFile } from "node:fs/promises";
import { dateOf, isWhole } from "./hosted/values.js";
import { createHash, randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { gzip as gzipCallback } from "node:zlib";
import { PassThrough } from "node:stream";
import type { ComputerSpec, Refusal } from "./provider.js";
import { type ComputerErrorCode, ok, type Result } from "./result.js";
import { vendorSdk } from "./vendor-sdk.js";

/** One output chunk of a process (T SandboxProcessOutput). */
interface SdkOutput {
	stream: "stdout" | "stderr";
	data: Uint8Array;
}

/** A process run() started (T SandboxProcess), as far as exec calls it. */
interface SdkProcess {
	output: AsyncIterable<SdkOutput>;
	sendInput(data: Uint8Array): Promise<void>;
	closeStdin(): Promise<void>;
	kill(): Promise<void>;
	/** Lets go of the process without ending it: what it runs keeps running. */
	disconnect(): Promise<void>;
	wait(): Promise<{ status: string; exitCode?: number }>;
}

/** A sandbox as the SDK gives one (T Sandbox): its fields as last read, and the calls this host makes. */
interface SdkSandbox {
	id: string;
	name?: string;
	status: string;
	labels?: Record<string, string>;
	vcpuCount?: number;
	memSizeMiB?: number;
	createdAt?: Date;
	exitReason?: string;
	run(command: string, options: { env: Record<string, string>; collectOutput: false }): Promise<SdkProcess>;
	stop(): Promise<unknown>;
	start(): Promise<unknown>;
	pause(): Promise<unknown>;
	resume(): Promise<unknown>;
	delete(): Promise<unknown>;
}

/** What create sends (T CreateSandboxRequest), as far as this host fills it. */
interface SdkCreate {
	name: string;
	baseImage: string;
	labels: Record<string, string>;
	maxTtlSeconds: number;
	/** What Archil does at maxTtlSeconds: delete it, or pause it (Archil's default). */
	onTimeout: "delete" | "pause";
	idleTtlSeconds: number;
	vcpuCount?: number;
	memSizeMiB?: number;
	network?: { egress: { default: "deny" } };
}

/** The client's sandboxes (T Sandboxes). */
interface SdkClient {
	sandboxes: {
		create(request: SdkCreate, options: { wait: boolean }): Promise<SdkSandbox>;
		get(id: string): Promise<SdkSandbox>;
		list(): Promise<SdkSandbox[]>;
	};
}

/** The SDK's Archil class, the host's own `disk` package's. Held as the SDK's slice inside; the published type is `object`. */
export type ArchilClass = object;
type SdkArchil = new (options: { apiKey: string; region: string }) => SdkClient;

/** The Archil provider's options: the key, the region and the SDK, then the shared adapter's (HostedOptions). */
export interface ArchilProviderOptions extends Omit<HostedOptions, "kind" | "desktop"> {
	/** The account's API key (ARCHIL_API_KEY). The caller passes it; this provider never reads it from the environment. */
	apiKey: string;
	/** The region its sandboxes and disks are in (the archilRegion setting), such as aws-us-east-1. */
	region: string;
	/** The SDK's Archil class: the host's `disk` package's. */
	Archil: ArchilClass;
}

/** What create() takes: the provider's options, the SDK's Archil class optional (default the host's disk package's). */
export interface ArchilOptions extends Omit<ArchilProviderOptions, "Archil"> {
	Archil?: ArchilClass;
}

/**
 * An ArchilProvider from its options alone; it reads no environment. The key is options.apiKey and nowhere else, and the
 * SDK's Archil class is the host's disk package's unless given. Throws in words when an option is missing or wrong,
 * never echoing the key, before the SDK loads.
 */
export async function create(options: ArchilOptions): Promise<ArchilProvider> {
	const { Archil: given, ...rest } = options ?? ({} as ArchilOptions);
	settingsProblem(rest);
	const Archil = given ?? (await vendorSdk<{ Archil: ArchilClass }>(ARCHIL.label, "disk")).Archil;
	return new ArchilProvider({ ...rest, Archil });
}

/** The conformance CLI's module for Archil: its live switch, the run's 30-minute cap, its disk folders and own cases. */
export const conformance = () => import("./conformance/archil-sandbox.js");

/** The regions the SDK takes (S: a client of any other throws). */
export const ARCHIL_REGIONS: readonly string[] = ["aws-us-east-1", "aws-us-west-2", "aws-eu-west-1", "gcp-us-central1"];
/** Every computer's name starts with this (MachineRequest.name): the listing keeps those alone. */
const NAME_PREFIX = "computer-";
/** A sandbox's longest maxTtlSeconds, and its shortest (T CreateSandboxRequest, the API's bounds). */
const MAX_TTL_S = 86_400;
const MIN_TTL_S = 60;
/** A sandbox's sizes (T CreateSandboxRequest): 1 to 32 vCPU, 256 to 65536 MiB. */
const CPUS = { least: 1, most: 32 };
const MEMORY_MIB = { least: 256, most: 65_536 };
/** A public OCI reference: a registry path, then a tag or a digest. */
const IMAGE = /^[a-z0-9][a-z0-9._:/-]*[a-z0-9](:[A-Za-z0-9_][A-Za-z0-9._-]{0,127}|@sha256:[0-9a-f]{64})?$/;
/** Archil's labels (its create's 400 words, live 12-03): a value of 1 to 63 letters, digits and ._-, at most 32 labels. */
const LABEL_VALUE_BYTES = 63;
const LABEL_COUNT = 32;
/** The PATH a process runs with: the system's directories alone. */
const ROOT_PATH = "/usr/sbin:/usr/bin:/sbin:/bin";
/** The env names that carry a process's argv, in order. */
const ARGV = (i: number) => `AGENTRUN_ARGV_${i}`;
/** The daemon files a provider of this process compressed ahead of its first create (primeUpload). */
const primed = new Set<string>();
/** Reads and compresses the daemon at `path` in the background, once per path in this process, so the server's first
 *  create uploads it as fast as its later ones (the compression took 0.2 s to 2.9 s of the first create's upload under
 *  load, 12-03). A file that is not there is create's to say (daemon_read), never this. */
function primeUpload(path: string): void {
	if (primed.has(path)) return;
	primed.add(path);
	readFile(path).then((bytes) => compressedOf(bytes)).catch(() => primed.delete(path));
}
/** How much base64 text an upload writes to exec's stdin at a time. */
const UPLOAD_PIECE_CHARS = 1 << 20;
/** The last content an upload compressed, by its sha256, and its gzip (level 3: within 5% of level 6's size at half
 *  its time). One entry: a server uploads one daemon per architecture, so a second content replaces the first. */
let compressed: { readonly sha: string; readonly gzip: Promise<Buffer> } | undefined;
/** Compressed on libuv's pool, never on the event loop: a server's other runs go on while its first create compresses. */
const compressedOf = (bytes: Uint8Array): Promise<Buffer> => {
	const sha = createHash("sha256").update(bytes).digest("hex");
	if (compressed?.sha !== sha) {
		const gzip = promisify(gzipCallback)(bytes, { level: 3 });
		compressed = { sha, gzip };
		// A compression that fails is tried again by the next upload.
		gzip.catch(() => {
			if (compressed?.gzip === gzip) compressed = undefined;
		});
	}
	return compressed.gzip;
};

/** Archil's states as the adapter's (T SandboxStatus); one unknown here is stopped, so the janitor still ends it. */
const STATES: Readonly<Record<string, Machine["state"] | "none">> = {
	pending: "starting",
	running: "running",
	pausing: "stopped",
	paused: "stopped",
	stopping: "stopped",
	stopped: "stopped",
	exited: "gone",
	failed: "gone",
	deleting: "gone",
	deleted: "none",
};
/** The states a stop has nothing to end in: delete goes straight to its delete. */
const INACTIVE = new Set(["stopping", "stopped", "exited", "failed", "deleting", "deleted"]);

/** The key and region, held to what the SDK takes, in words that name the setting and never the key. */
function settingsProblem({ apiKey, region }: { apiKey?: unknown; region?: unknown }): void {
	if (typeof apiKey !== "string" || apiKey === "") throw new Error("options.apiKey, the Archil API key (ARCHIL_API_KEY), is required: the provider reads no environment, so the caller passes it");
	if (typeof region !== "string" || !ARCHIL_REGIONS.includes(region)) {
		throw new Error(`options.region, the Archil region (the archilRegion setting), must be one of ${ARCHIL_REGIONS.join(", ")}, the region of the key and its disks, not ${JSON.stringify(region)}`);
	}
}

/** The SDK's errors carry the HTTP status (S ArchilError.status). */
const statusOf = (error: unknown): number | undefined => {
	const status = (error as { status?: unknown } | null)?.status;
	return typeof status === "number" ? status : undefined;
};

function codeOf(error: unknown): ComputerErrorCode {
	const status = statusOf(error);
	if (status === 404) return "not_found";
	if (status === 401 || status === 403) return "denied";
	if (status === 409) return "exists";
	if (status === 400 || status === 422) return "invalid";
	if (status === 429 || status === 503) return "limit";
	return "vendor";
}

/** The env name of an exec's exit mark: a fresh nonce per exec, which the command takes and unsets. */
const EXIT_MARK = "AGENTRUN_EXIT_MARK";
/** How long the command's shell outlives its exit mark: the host's detach lands well inside it. */
const DETACH_GRACE_S = 3;

/**
 * The command run() is given: argv from env, which it then unsets, so no argument is ever quoted into it. Archil ends
 * every process an exec started (a setsid or nohup child too) when the exec exits while its connection is attached, and
 * leaves them running when the connection detached first (live, 12-03). So the command runs argv as a child, then marks
 * its exit on stdout and then stderr (a NUL, the nonce and the code: JSON, the bridge's wire, holds no NUL), and stays
 * DETACH_GRACE_S longer: the host reads the code off the marks and detaches before the shell ends, so a daemon the
 * command started (computerd init, the archil client, sync-serve) outlives it, as on every other vendor.
 */
export function argvCommand(count: number): string {
	const names = Array.from({ length: count }, (_, i) => ARGV(i));
	return `m=$${EXIT_MARK}; set -- ${names.map((name) => `"$${name}"`).join(" ")}; unset ${EXIT_MARK} ${names.join(" ")}; "$@"; r=$?; printf '\\000%s %d\\n' "$m" "$r"; printf '\\000%s %d\\n' "$m" "$r" >&2; sleep ${DETACH_GRACE_S}; exit "$r"`;
}

/**
 * One stream's exit mark, cut from its bytes as they come: what precedes it is passed on at once, except a tail that
 * could be the mark's start (it begins with a NUL, which the bridge's JSON never holds), which waits for the next chunk.
 * Once the whole mark has come, `code` is the command's exit code, and anything after it is dropped.
 */
class ExitMarkCut {
	code: number | undefined;
	#held = Buffer.alloc(0);
	readonly #mark: Buffer;
	readonly #emit: (bytes: Buffer) => void;
	constructor(nonce: string, emit: (bytes: Buffer) => void) {
		this.#mark = Buffer.from(`\0${nonce} `);
		this.#emit = emit;
	}
	push(chunk: Uint8Array): void {
		if (this.code !== undefined) return;
		const bytes = this.#held.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.#held, chunk]);
		this.#held = Buffer.alloc(0);
		const at = bytes.indexOf(this.#mark);
		if (at >= 0) {
			if (at > 0) this.#emit(bytes.subarray(0, at));
			const end = bytes.indexOf(0x0a, at + this.#mark.length);
			if (end < 0) {
				this.#held = bytes.subarray(at);
				return;
			}
			const code = Number(bytes.subarray(at + this.#mark.length, end).toString("latin1"));
			this.code = Number.isInteger(code) ? code : -1;
			return;
		}
		// The longest tail that is the mark's start waits; the rest goes now.
		let keep = Math.min(bytes.length, this.#mark.length - 1);
		while (keep > 0 && !this.#mark.subarray(0, keep).equals(bytes.subarray(bytes.length - keep))) keep--;
		if (bytes.length > keep) this.#emit(bytes.subarray(0, bytes.length - keep));
		if (keep > 0) this.#held = bytes.subarray(bytes.length - keep);
	}
	/** What waits at the stream's end, passed on: it was never a mark. */
	flush(): void {
		if (this.code === undefined && this.#held.length > 0) this.#emit(this.#held);
		this.#held = Buffer.alloc(0);
	}
}

/** One chunk of a process's output into a stream, unless the stream has ended. */
const push = (stream: PassThrough, data: Uint8Array) => void (stream.writableEnded || stream.write(data));

/** Archil's persistent sandboxes as a MachineHost (./host.ts). */
export class ArchilHost implements MachineHost {
	readonly descriptor = ARCHIL;
	readonly facts: HostFacts = {
		daemon: "child",
		isolation: "microvm",
		lifetime: "janitor",
		maxLifetimeMs: MAX_TTL_S * 1000,
		arch: "amd64",
		vendorAgentPorts: [],
		// Archil takes a label value of 1 to 63 of letters, digits and ._- alone (its 400 on create, live 12-03): an ISO
		// deadline or the mount's JSON is neither, so the adapter packs the labels (hosted/values.ts packLabels).
		labels: { count: LABEL_COUNT, packed: { valueBytes: LABEL_VALUE_BYTES } },
		parks: "pause",
	};
	readonly #client: SdkClient;
	readonly #region: string;
	/** Each sandbox create or get gave, by id, for its calls: let go of at its delete. */
	readonly #sandboxes = new Map<string, SdkSandbox>();

	constructor(client: SdkClient, region: string) {
		this.#client = client;
		this.#region = region;
	}

	errorCode(error: unknown): ComputerErrorCode {
		return codeOf(error);
	}

	/**
	 * A size within Archil's bounds and a public OCI image (the labels are packed: the adapter holds them to Archil's room).
	 */
	check(spec: Partial<ComputerSpec>): Refusal[] {
		const refusals: Refusal[] = [];
		const { cpus, memoryMb, image } = spec;
		if (cpus !== undefined && !(isWhole(cpus) && cpus >= CPUS.least && cpus <= CPUS.most)) refusals.push({ field: "cpus", message: `an Archil sandbox has ${CPUS.least} to ${CPUS.most} vCPU, a whole number, not ${JSON.stringify(cpus)}` });
		if (memoryMb !== undefined && !(isWhole(memoryMb) && memoryMb >= MEMORY_MIB.least && memoryMb <= MEMORY_MIB.most)) {
			refusals.push({ field: "memoryMb", message: `an Archil sandbox has ${MEMORY_MIB.least} to ${MEMORY_MIB.most} MiB of memory, a whole number, not ${JSON.stringify(memoryMb)}` });
		}
		if (typeof image === "string" && image !== "" && !IMAGE.test(image)) {
			refusals.push({ field: "image", message: `an image is a public OCI reference, such as "${boxImageRef()}" (the box image)` });
		}
		return refusals;
	}

	/**
	 * sandboxes.create, answering its id at once (wait false: the adapter waits for running). The backstop is Archil's
	 * maxTtlSeconds, at which Archil deletes it (onTimeout delete: never a pause, which would read as a run's park and be
	 * resumed by attach), the idle timer is off, since a
	 * computer with no process attached is still in use, and network none adds Archil's egress deny under init's own. No
	 * native mount: the run's folder is the helper's (mount kind archil).
	 */
	async create(req: MachineRequest, _ctx: HostCall): Promise<{ id: string }> {
		const ttl = Math.min(MAX_TTL_S, Math.max(MIN_TTL_S, Math.ceil((Date.parse(req.backstopAt) - Date.now()) / 1000)));
		const sandbox = await this.#client.sandboxes.create(
			{
				name: req.name,
				baseImage: req.image,
				labels: req.labels,
				maxTtlSeconds: Number.isFinite(ttl) ? ttl : MAX_TTL_S,
				onTimeout: "delete",
				idleTtlSeconds: 0,
				...(req.cpus === undefined ? {} : { vcpuCount: req.cpus }),
				...(req.memoryMb === undefined ? {} : { memSizeMiB: req.memoryMb }),
				...(req.egress ? {} : { network: { egress: { default: "deny" as const } } }),
			},
			{ wait: false },
		);
		this.#sandboxes.set(sandbox.id, sandbox);
		return { id: sandbox.id };
	}

	/** sandboxes.get: Archil's state, labels, size and mounts; a 404 or a deleted sandbox is none. */
	async get(id: string, _ctx: HostCall): Promise<Machine | undefined> {
		const sandbox = await this.#read(id);
		if (sandbox === undefined) return undefined;
		return this.#machineOf(sandbox);
	}

	/**
	 * sandboxes.list, every page, with no filter of Archil's (its label and name filters are newer than the API this was
	 * read against): the computers' name prefix and every asked label are held here.
	 */
	async list(labels: Record<string, string>, _ctx: HostCall): Promise<Machine[]> {
		const asked = Object.entries(labels);
		const listed = await this.#client.sandboxes.list();
		return listed
			.filter((sandbox) => (sandbox.name ?? "").startsWith(NAME_PREFIX))
			.map((sandbox) => this.#machineOf(sandbox))
			.filter((machine): machine is Machine => machine !== undefined && asked.every(([name, value]) => machine.labels[name] === value));
	}

	/** Stop, then delete: a running or paused sandbox is stopped first. One Archil no longer has is deleted already. */
	async delete(id: string, _ctx: HostCall): Promise<void> {
		const sandbox = await this.#read(id);
		if (sandbox === undefined) return;
		if (!INACTIVE.has(sandbox.status)) await this.#missingOk(sandbox.stop());
		await this.#missingOk(sandbox.delete());
		this.#sandboxes.delete(id);
	}

	/**
	 * A process through the sandbox's process API: argv in env (AGENTRUN_ARGV_0..n) with PATH the system's directories,
	 * no PTY, no output kept by the SDK. Its output goes to stdout and stderr by the stream each chunk names, as it
	 * comes; write is sendInput, end is closeStdin, kill is the SDK's kill; its exit code is the process's, or -1 when
	 * it was killed or none was read.
	 */
	/**
	 * Puts bytes at path as root: gzip-compressed, then base64 text through exec's stdin in pieces, decoded and
	 * decompressed by root (the box image is Debian's, with gzip). For the daemon, about a third of the bytes the
	 * adapter's default (uploadThroughExec, base64 alone) sends: the upload was the longest step of a create (1.2 s of
	 * 8.5 MB, 12-03). The compressed bytes are kept for the last content uploaded (compressedOf), so a server's creates
	 * after its first compress nothing.
	 */
	async upload(id: string, path: string, bytes: Uint8Array, ctx: HostCall): Promise<void> {
		const text = (await compressedOf(bytes)).toString("base64");
		const proc = await this.exec(id, ["sh", "-c", 'umask 077 && head -c "$2" | base64 -d | gzip -dc > "$1"', "sh", path, String(text.length)], ctx);
		const said: Uint8Array[] = [];
		const drained = Promise.all([proc.stdout, proc.stderr].map(async (stream) => {
			for await (const chunk of stream) said.push(chunk);
		}));
		for (let at = 0; at < text.length; at += UPLOAD_PIECE_CHARS) await proc.write(Buffer.from(text.slice(at, at + UPLOAD_PIECE_CHARS), "latin1"));
		const code = await proc.wait();
		await drained;
		if (code !== 0) throw new HostError("vendor", `the upload to ${path} exited with ${code}: ${Buffer.concat(said).toString("utf8").trim().slice(0, 300)}`);
	}

	async exec(id: string, argv: readonly string[], _ctx: HostCall): Promise<MachineProcess> {
		if (argv.length === 0) throw new HostError("invalid", "exec needs a command: argv is empty");
		const sandbox = await this.#sandbox(id);
		const nonce = `agentrun-exit-${randomBytes(16).toString("hex")}`;
		const env: Record<string, string> = { PATH: ROOT_PATH, [EXIT_MARK]: nonce };
		argv.forEach((word, i) => (env[ARGV(i)] = word));
		const proc = await sandbox.run(argvCommand(argv.length), { env, collectOutput: false });
		const out = new PassThrough();
		const err = new PassThrough();
		const cuts = { stdout: new ExitMarkCut(nonce, (bytes) => push(out, bytes)), stderr: new ExitMarkCut(nonce, (bytes) => push(err, bytes)) };
		let detached = false;
		const exited = (async () => {
			try {
				for await (const chunk of proc.output) {
					cuts[chunk.stream === "stderr" ? "stderr" : "stdout"].push(chunk.data);
					// Both marks in: the command has ended and said all it had. Detach before its shell ends, so what it
					// started keeps running (argvCommand).
					if (cuts.stdout.code !== undefined && cuts.stderr.code !== undefined) {
						detached = true;
						await proc.disconnect().catch(() => {});
						break;
					}
				}
			} catch {
				// An output stream that broke has given what it had.
			}
			cuts.stdout.flush();
			cuts.stderr.flush();
			out.end();
			err.end();
			if (detached) return cuts.stderr.code as number;
			try {
				const result = await proc.wait();
				return typeof result.exitCode === "number" ? result.exitCode : -1;
			} catch {
				return -1;
			}
		})();
		return {
			stdout: out,
			stderr: err,
			write: (bytes) => proc.sendInput(bytes),
			end: async () => {
				if (!detached) await proc.closeStdin();
			},
			wait: () => exited,
			kill: async () => {
				if (!detached) await proc.kill().catch(() => {});
				out.end();
				err.end();
			},
		};
	}

	/** Pauses a sandbox: its memory and processes are kept, its connections close. */
	async pause(id: string, _ctx: HostCall): Promise<void> {
		await (await this.#sandbox(id)).pause();
	}

	/** Runs a paused sandbox again, its processes as they were. */
	async resume(id: string, _ctx: HostCall): Promise<void> {
		await (await this.#sandbox(id)).resume();
	}

	/** Stops a sandbox: every process ends, its disk and mounts are kept. */
	async stop(id: string, _ctx: HostCall): Promise<void> {
		await (await this.#sandbox(id)).stop();
	}

	/** Boots a stopped sandbox from its disk, with the mounts it was made with: start names none. */
	async start(id: string, _ctx: HostCall): Promise<void> {
		await (await this.#sandbox(id)).start();
	}

	/** A sandbox as the adapter reads a machine; a deleted one is none. */
	#machineOf(sandbox: SdkSandbox): Machine | undefined {
		const state = STATES[sandbox.status];
		if (state === "none") return undefined;
		const created = dateOf(sandbox.createdAt);
		const cpus = positive(sandbox.vcpuCount);
		const memoryMb = positive(sandbox.memSizeMiB);
		const resources = { ...(cpus === undefined ? {} : { cpus }), ...(memoryMb === undefined ? {} : { memoryMb }) };
		// A gone one in Archil's words where it gives them; one in a status this host doesn't know is listed as stopped, so
		// the janitor still ends it.
		const why = state === "gone" ? sandbox.exitReason || `Archil reads it as ${sandbox.status}` : state === undefined ? `Archil reads its status as ${sandbox.status}` : undefined;
		return {
			id: sandbox.id,
			labels: { ...(sandbox.labels ?? {}) },
			state: state ?? "stopped",
			...(sandbox.status === "paused" || sandbox.status === "pausing" ? { parked: true as const } : {}),
			...(why === undefined ? {} : { why }),
			...(created ? { createdAt: created } : {}),
			...(Object.keys(resources).length > 0 ? { resources } : {}),
		};
	}

	/** The sandbox, read fresh; a 404 is none. */
	async #read(id: string): Promise<SdkSandbox | undefined> {
		try {
			const sandbox = await this.#client.sandboxes.get(id);
			this.#sandboxes.set(id, sandbox);
			return sandbox;
		} catch (error) {
			if (statusOf(error) !== 404) throw error;
			this.#sandboxes.delete(id);
			return undefined;
		}
	}

	/** The sandbox's handle for its calls: the one create or get gave, else a get; none is not_found. */
	async #sandbox(id: string): Promise<SdkSandbox> {
		const held = this.#sandboxes.get(id) ?? (await this.#read(id));
		if (held === undefined) throw new HostError("not_found", `Archil has no sandbox ${id}`);
		return held;
	}

	/** A call whose 404 means the work is done already. */
	async #missingOk(call: Promise<unknown>): Promise<void> {
		try {
			await call;
		} catch (error) {
			if (statusOf(error) !== 404) throw error;
		}
	}
}

/** A positive finite figure of a vendor's answer, else undefined: never guessed. */
const positive = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined);

/**
 * Computers that are Archil sandboxes, on the shared adapter: a sandbox (kind linux) from the box image, its run folder
 * the shared Archil mount (mount kind archil) or a synced folder.
 */
export class ArchilProvider extends HostedProvider {
	/** The box image, public: Archil pulls it at create, so there is nothing to prepare ahead of it. */
	async prepareImage(): Promise<Result<string>> {
		return ok(boxImageRef());
	}

	constructor(options: ArchilProviderOptions) {
		const { apiKey, region, Archil, ...rest } = options ?? ({} as ArchilProviderOptions);
		settingsProblem({ apiKey, region });
		if (typeof Archil !== "function") throw new Error("options.Archil must be the disk SDK's Archil class");
		const client = new (Archil as unknown as SdkArchil)({ apiKey, region });
		super(new ArchilHost(client, region), { ...rest, kind: "linux" });
		primeUpload(rest.daemonPath ?? hostedDaemonPath(this.host.facts.arch));
	}
}
