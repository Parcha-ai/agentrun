// The Archil host: a Linux sandbox on Archil's persistent sandboxes, microVMs that keep their disk through a stop and
// their memory through a pause, every call through Archil's JS SDK (the `disk` package, this package's optional
// dependency), of which it names only the slice it calls. Every computer starts from our box image, a public OCI ref
// (box-image.ts boxImageRef). The run's folder is the shared Archil mount (mount kind "archil", mount-archil.ts): the
// image's root helper mounts the run's folder with the run's own minted token, given on its stdin. Archil's own native
// mount is never used: its client's token, root-readable in the box, reaches the disk's other folders (live, 12-01).
//
// Every process the adapter runs (computerd's upload, install and start, the stdio bridge) goes through the sandbox's
// process API, no PTY: stdout and stderr apart, stdin as bytes, the exit code, a kill. Its argv is passed in env, never
// quoted into the command. The SDK's slice and its sources, named S and T here: ./archil-sdk.ts.
//
// The sandboxes that outlive a run are ./archil-lasting.ts, under a name of their own: nothing here lists, attaches or
// deletes one.
//
// Live (12-03, aws-us-east-1): processes run as root; label values are 1 to 63 of letters, digits and ._- (so they are
// packed); the sandbox id is the wire's sandbox_id.
import { ArchilLasting, bounded, Late } from "./archil-lasting.js";
import { onlyHosts, readsAs } from "./archil-rule.js";
import { codeOf, type SdkClient, type SdkNetwork, type SdkRule, type SdkSandbox, statusOf } from "./archil-sdk.js";
import { BOX_DEV_IMAGE, boxDevImageRef, boxImageRef } from "./box-image.js";
import { ARCHIL } from "./descriptors/archil.js";
import { type HostCall, type HostDescriptor, HostError, type HostFacts, type Machine, type MachineHost, type MachineProcess, type MachineRequest } from "./host.js";
import { daemonAt, HostedProvider, type HostedOptions, hostedDaemonPath } from "./hosted/provider.js";
import { runToExit } from "./hosted/process.js";
import { dateOf, isWhole } from "./hosted/values.js";
import { randomBytes } from "node:crypto";
import { PassThrough } from "node:stream";
import type { ComputerSpec, Refusal } from "./provider.js";
import { type ComputerErrorCode, ok, type Result } from "./result.js";
import { vendorSdk } from "./vendor-sdk.js";
import { waitUntil } from "./wait.js";

/** The SDK's Archil class, the host's own `disk` package's. Held as the SDK's slice inside; the published type is `object`. */
export type ArchilClass = object;
export type SdkArchil = new (options: { apiKey: string; region: string }) => SdkClient;

/** The Archil provider's options: the key, the region and the SDK, then the shared adapter's (HostedOptions). */
export interface ArchilProviderOptions extends Omit<HostedOptions, "kind" | "desktop"> {
	/** The account's API key (ARCHIL_API_KEY). The caller passes it; this provider never reads it from the environment. */
	apiKey: string;
	/** The region its sandboxes and disks are in (the archilRegion setting), such as aws-us-east-1. */
	region: string;
	/** The SDK's Archil class: the host's `disk` package's. */
	Archil: ArchilClass;
	/** "dev": its computers start from the dev box image (boxDevImageRef), the configuration `image: "dev"` selects
	 *  (descriptors/archil.ts); absent, from the box image. */
	box?: typeof BOX_DEV_IMAGE;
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
/** Every computer's name starts with this (MachineRequest.name). */
const NAME_PREFIX = "computer-";
/** A sandbox's longest maxTtlSeconds, and its shortest (T CreateSandboxRequest, the API's bounds). */
const MAX_TTL_S = 86_400;
const MIN_TTL_S = 60;
function ttlSeconds(at: string): number {
	const ttl = Math.ceil((Date.parse(at) - Date.now()) / 1000);
	return Number.isFinite(ttl) ? Math.min(MAX_TTL_S, Math.max(MIN_TTL_S, ttl)) : MAX_TTL_S;
}
/** A sandbox's sizes (T CreateSandboxRequest): 1 to 32 vCPU, 256 to 65536 MiB. */
const CPUS = { least: 1, most: 32 };
const MEMORY_MIB = { least: 256, most: 65_536 };
/** A public OCI reference: a registry path, then a tag or a digest. */
const IMAGE = /^[a-z0-9][a-z0-9._:/-]*[a-z0-9](:[A-Za-z0-9_][A-Za-z0-9._-]{0,127}|@sha256:[0-9a-f]{64})?$/;
/** Archil's labels (its create's 400 words, live 12-03): a value of 1 to 63 letters, digits and ._-, at most 32 labels. */
const LABEL_VALUE_BYTES = 63;
const LABEL_COUNT = 32;
const ROOT_PATH = "/usr/sbin:/usr/bin:/sbin:/bin";
const ARGV = (i: number) => `AGENTRUN_ARGV_${i}`;
/** Reads the daemon at `path` and starts its gzip (daemonAt's, the one every create uploads) after the constructor
 *  returns, so the server's first create finds it made (the compression took 0.2 s to 2.9 s of the first create's
 *  upload under load, 12-03). A file that is not there is create's to say (daemon_read), never this. */
function primeUpload(path: string): void {
	setImmediate(() => {
		try {
			daemonAt(path).gz().catch(() => {});
		} catch {
			// No daemon to read: create says so.
		}
	});
}
const UPLOAD_PIECE_CHARS = 1 << 20;

/** Archil's states as the adapter's (T SandboxStatus). */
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
export function settingsProblem({ apiKey, region }: { apiKey?: unknown; region?: unknown }): void {
	if (typeof apiKey !== "string" || apiKey === "") throw new Error("options.apiKey, the Archil API key (ARCHIL_API_KEY), is required: the provider reads no environment, so the caller passes it");
	if (typeof region !== "string" || !ARCHIL_REGIONS.includes(region)) {
		throw new Error(`options.region, the Archil region (the archilRegion setting), must be one of ${ARCHIL_REGIONS.join(", ")}, the region of the key and its disks, not ${JSON.stringify(region)}`);
	}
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

/** Archil's own tool in every sandbox, asked for the sandbox's services: a JSON array. */
const SERVICES = ["/opt/archil/archil-sandbox", "services", "list"];
/** A JSON array's items; undefined for any other text. */
function listOf(text: string): unknown[] | undefined {
	try {
		const value: unknown = JSON.parse(text);
		return Array.isArray(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

const push = (stream: PassThrough, data: Uint8Array) => void (stream.writableEnded || stream.write(data));

/** What this host's create takes: a machine's request, which here may also name the only hosts the machine reaches. */
export interface ArchilRequest extends Omit<MachineRequest, "egress"> {
	/** `only`: exact host names, held by Archil's own rule from the first boot. No other host of this package takes a list. */
	egress: boolean | { only: readonly string[] };
}
/** A create Archil gave no answer to in time: it may have made the sandbox all the same. */
export class LostCreate extends HostError {}
/** The pauses between two reads of a sandbox that starts, ms: one runs about 2 s after its create. */
const START_POLL_MS = { minMs: 100, maxMs: 500 };

/** Whose sandboxes a host makes: the names it gives them, and the provider its errors name. */
export interface ArchilHostOptions {
	/** Every sandbox's name starts with this, and the listing keeps those alone. */
	namePrefix?: string;
	descriptor?: HostDescriptor;
}

/** Archil's persistent sandboxes as a MachineHost (./host.ts). */
export class ArchilHost implements MachineHost {
	readonly descriptor: HostDescriptor = ARCHIL;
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
		keeps: "pause",
	};
	readonly #client: SdkClient;
	readonly #namePrefix: string;
	/** Each sandbox create or get gave, by id, for its calls: let go of at its delete. */
	readonly #sandboxes = new Map<string, SdkSandbox>();
	readonly lasting: ArchilLasting;

	constructor(client: SdkClient, { namePrefix = NAME_PREFIX, descriptor }: ArchilHostOptions = {}) {
		this.#client = client;
		this.#namePrefix = namePrefix;
		if (descriptor !== undefined) this.descriptor = descriptor;
		this.lasting = new ArchilLasting(client, { renewed: (id) => void this.#sandboxes.delete(id) });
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
	 * maxTtlSeconds. Archil deletes a run's machine then and pauses an agent's own, a choice fixed at create.
	 * The idle timer is off, since a computer with no process attached is still in use. A request
	 * with no egress (network none and no Archil mount, whose helper needs Archil's endpoints) adds Archil's egress deny
	 * under init's own. No native mount: the run's folder is the helper's (mount kind archil).
	 *
	 * With a list of hosts the rule goes out with the create too, and the id is answered only once the sandbox runs and
	 * Archil reads that rule back, all of it within ctx's bound. No sandbox is left otherwise: one that Archil answers with
	 * later is deleted then, and one it never answers with ends at its time limit.
	 */
	async create(req: ArchilRequest, ctx: HostCall): Promise<{ id: string }> {
		const listed = typeof req.egress === "object" ? onlyHosts(req.egress.only) : undefined;
		const rule = listed ?? (req.egress ? undefined : { default: "deny" as const });
		if (listed !== undefined && ctx.signal?.aborted) throw new HostError("aborted", "the caller stopped before a sandbox was made");
		const started = Date.now();
		const making = this.#client.sandboxes.create(
			{
				name: req.name,
				baseImage: req.image,
				labels: req.labels,
				maxTtlSeconds: ttlSeconds(req.backstopAt),
				onTimeout: req.kept ? "pause" : "delete",
				idleTtlSeconds: 0,
				...(req.cpus === undefined ? {} : { vcpuCount: req.cpus }),
				...(req.memoryMb === undefined ? {} : { memSizeMiB: req.memoryMb }),
				...(rule === undefined ? {} : { network: { egress: rule } }),
			},
			{ wait: false },
		);
		const sandbox = await (listed === undefined ? making : this.#inTime(making, ctx));
		this.#sandboxes.set(sandbox.id, sandbox);
		if (listed !== undefined) await this.#heldTo(sandbox.id, listed, ctx, Math.max(1, ctx.timeoutMs - (Date.now() - started)));
		return { id: sandbox.id };
	}

	/** The sandbox a create answers with within ctx's bound. One it answers with after that is nobody's, and is deleted. */
	async #inTime(making: Promise<SdkSandbox>, ctx: HostCall): Promise<SdkSandbox> {
		try {
			return await bounded(making, ctx);
		} catch (error) {
			if (!(error instanceof Late)) throw error;
			making.then((late) => this.delete(late.id, { timeoutMs: ctx.timeoutMs })).catch(() => {});
			throw new LostCreate(ctx.signal?.aborted ? "aborted" : "timeout", `the create of a sandbox ${error.message}; it is deleted if Archil still answers with it, and ends at its time limit otherwise`);
		}
	}

	/**
	 * Waits until a sandbox just made runs, and reads its rule then. Archil answers the rule of one that is still pending too
	 * (live, 12-29), but the create answers a sandbox that runs. One that reads otherwise, or that no read settles in the ms
	 * left, is deleted, and the create fails.
	 */
	async #heldTo(id: string, rule: Required<SdkRule>, { timeoutMs, signal }: HostCall, leftMs: number): Promise<void> {
		const read = await waitUntil(
			async () => {
				const sandbox = await this.#client.sandboxes.get(id);
				return { status: sandbox.status, network: sandbox.status === "running" ? await sandbox.getNetwork() : undefined };
			},
			({ status }) => status !== "pending",
			{ boundMs: leftMs, ...START_POLL_MS, what: "a sandbox that runs, and its rule", ...(signal === undefined ? {} : { signal }) },
		);
		if (read.ok && readsAs(read.value.network, rule)) return;
		const why = !read.ok ? read.error.message : read.value.status === "running" ? `it reads ${JSON.stringify(read.value.network)}` : `the sandbox is ${read.value.status}`;
		const left = await this.delete(id, { timeoutMs }).then(
			() => "the sandbox was deleted",
			(error: unknown) => `its delete failed too (${error instanceof Error ? error.message : String(error)}), so Archil ends it at its time limit`,
		);
		throw new HostError(read.ok ? "refused" : read.error.code, `Archil did not read the outbound rule of ${id} back as it was sent: ${why}; ${left}`);
	}

	/** sandboxes.get: Archil's state, labels and size; a 404 or a deleted sandbox is none. */
	async get(id: string, _ctx: HostCall): Promise<Machine | undefined> {
		const sandbox = await this.#read(id);
		if (sandbox === undefined) return undefined;
		return this.#machineOf(sandbox);
	}

	/**
	 * sandboxes.list, every page, this host's name prefix and every asked label held here: the labels are stored packed
	 * (facts.labels.packed), so Archil's label filter can't match them, and its namePrefix filter is unproven live.
	 */
	async list(labels: Record<string, string>, _ctx: HostCall): Promise<Machine[]> {
		const asked = Object.entries(labels);
		const listed = await this.#client.sandboxes.list();
		return listed
			.filter((sandbox) => (sandbox.name ?? "").startsWith(this.#namePrefix))
			.map((sandbox) => this.#machineOf(sandbox))
			.filter((machine): machine is Machine => machine !== undefined && asked.every(([name, value]) => machine.labels[name] === value));
	}

	/** The outbound rule Archil reads for a sandbox now; undefined for one it no longer has. */
	async network(id: string): Promise<SdkNetwork | undefined> {
		return (await this.#read(id))?.getNetwork();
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
	 * Puts bytes at path as root: base64 text through exec's stdin in 1 MiB pieces, decoded by root. The daemon comes
	 * here already as its gzip (the adapter's, unpacked by install), so nothing is compressed again.
	 */
	async upload(id: string, path: string, bytes: Uint8Array, ctx: HostCall): Promise<void> {
		const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
		const proc = await this.exec(id, ["sh", "-c", 'umask 077 && head -c "$2" | base64 -d > "$1"', "sh", path, String(text.length)], ctx);
		const said: Uint8Array[] = [];
		const drained = Promise.all([proc.stdout, proc.stderr].map(async (stream) => {
			for await (const chunk of stream) said.push(chunk);
		}));
		for (let at = 0; at < text.length; at += UPLOAD_PIECE_CHARS) await proc.write(Buffer.from(text.slice(at, at + UPLOAD_PIECE_CHARS), "latin1"));
		const code = await proc.wait();
		await drained;
		if (code !== 0) throw new HostError("vendor", `the upload to ${path} exited with ${code}: ${Buffer.concat(said).toString("utf8").trim().slice(0, 300)}`);
	}

	/**
	 * A process through the sandbox's process API: argv in env (AGENTRUN_ARGV_0..n) with PATH the system's directories,
	 * no PTY, no output kept by the SDK. Its output goes to stdout and stderr by the stream each chunk names, as it
	 * comes; write is sendInput, end is closeStdin, kill is the SDK's kill; its exit code is the process's, or -1 when
	 * it was killed or none was read. A kill wakes no sandbox: over a connection that is gone it is sent only to one that
	 * reads running, and the process of any other is left as it is.
	 */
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
				if (!detached && (proc.connected || (await this.#runs(id)))) await proc.kill().catch(() => {});
				out.end();
				err.end();
			},
		};
	}

	/**
	 * What `archil services create` left in the sandbox, which Archil starts at every boot, before any outbound rule can be
	 * read. Its API lists none of them, so its tool in the sandbox is asked, by its own path: PATH's could be another's.
	 */
	async services(id: string, ctx: HostCall): Promise<string[]> {
		const what = "reading the sandbox's Archil services";
		const ran = await runToExit(this, id, SERVICES, { ms: ctx.timeoutMs, ...(ctx.signal ? { signal: ctx.signal } : {}), what });
		if (!ran.ok) throw new HostError(ran.error.code, ran.error.message);
		const { exitCode, stdout, stderr } = ran.value;
		const found = exitCode === 0 ? listOf(stdout) : undefined;
		if (found === undefined) throw new HostError("vendor", `${what} gave no list (exit ${exitCode}): ${`${stdout} ${stderr}`.trim().slice(0, 300)}`);
		return found.map((one) => String((one as { name?: unknown } | null)?.name ?? JSON.stringify(one)).slice(0, 100));
	}

	/** Pauses a sandbox: its memory and processes are kept, its connections close. */
	async pause(id: string, _ctx: HostCall): Promise<void> {
		await (await this.#sandbox(id)).pause();
	}

	/** Runs a paused sandbox again, its processes as they were. */
	async resume(id: string, _ctx: HostCall): Promise<void> {
		await (await this.#sandbox(id)).resume();
	}

	/** The pause timer bounds one stretch running, up to Archil's day. A pause may outlast all of it, so set it
	 *  from now on every claimed attach, once the sandbox is running. A run's deadline never moves here. */
	async backstop(id: string, at: string, _ctx: HostCall): Promise<void> {
		await (await this.#sandbox(id)).setTimeout({ timeoutSeconds: ttlSeconds(at), idleTtlSeconds: 0 });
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
			...(sandbox.status === "pausing" ? { parking: true as const } : {}),
			...(sandbox.status === "deleting" ? { deleting: true as const } : {}),
			...(why === undefined ? {} : { why }),
			...(created ? { createdAt: created } : {}),
			...(Object.keys(resources).length > 0 ? { resources } : {}),
		};
	}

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

	/** Whether sandbox id reads running, by a read that wakes none; false where it can't be read. */
	async #runs(id: string): Promise<boolean> {
		return this.#client.sandboxes.get(id).then(({ status }) => status === "running", () => false);
	}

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
	readonly #box: typeof BOX_DEV_IMAGE | undefined;

	/** The box image, or the dev box image for box "dev", public: Archil pulls it at create, so there is nothing to prepare
	 *  ahead of it. */
	async prepareImage(): Promise<Result<string>> {
		return ok(this.#box === BOX_DEV_IMAGE ? boxDevImageRef() : boxImageRef());
	}

	constructor(options: ArchilProviderOptions) {
		const { apiKey, region, Archil, box, ...rest } = options ?? ({} as ArchilProviderOptions);
		settingsProblem({ apiKey, region });
		if (typeof Archil !== "function") throw new Error("options.Archil must be the disk SDK's Archil class");
		if (box !== undefined && box !== BOX_DEV_IMAGE) throw new Error(`options.box is ${JSON.stringify(BOX_DEV_IMAGE)} (the dev box image) or absent (the box image), not ${JSON.stringify(box)}`);
		const client = new (Archil as unknown as SdkArchil)({ apiKey, region });
		super(new ArchilHost(client), { ...rest, kind: "linux" });
		this.#box = box;
		primeUpload(rest.daemonPath ?? hostedDaemonPath(this.host.facts.arch));
	}
}
