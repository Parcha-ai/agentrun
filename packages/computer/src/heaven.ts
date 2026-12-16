// The legacy Heaven Pools host: a Linux sandbox or desktop on a Heaven Computer, a persistent KVM virtual machine with root, in one
// pool of the key's account, over Heaven's REST API (https://heaven.dev/v1, the key as a bearer token). Sources: A = the
// API reference (https://pools.heaven.dev/docs/reference), C = Computers (https://pools.heaven.dev/docs/computers), M = managing
// Computers (https://pools.heaven.dev/docs/managing-computers), I = images (https://pools.heaven.dev/docs/images). A Computer is made
// from the box image's public registry tag (I: container images), under an Idempotency-Key, read and deleted by its name,
// and listed by the tag agentrun in the pool. Every command (the daemon's upload, its install, init's start, the stdio
// bridge) goes over SSH through the shared SshExec (./hosted/ssh-exec.ts) to Heaven's SSH gateway, port 22 of the API's
// host, as the Computer's name with the account's SSH key (C: NAME@heaven.dev), the gateway's host key pinned to the
// one Heaven publishes (https://pools.heaven.dev/docs/ssh, verify the host key). The box image names no login user, so
// the login is root (I: root unless the image's heaven.dev/login-user label names another). The API's exec (A: POST
// /v1/computer/exec) takes its stdin whole or as the request's body and ends a streamed command after an hour, so it is
// not used.
//
// Heaven keeps no key-value labels: a Computer has a comment of one line of 200 bytes (A: create) and tags (C: tags and
// comments), at most 16 of 32 lowercase letters, digits and dashes (Heaven's own refusals, measured). So every Computer
// carries the tag agentrun, which list asks for, and its labels go as JSON, deflated: the first 141 bytes base64url in
// the comment, after agentrun:, the rest in up to 15 tags of 18 bytes each in lowercase base32, ar<part><base32>.
// Heaven's listing answers tags and no comment, so list reads each Computer it finds.
//
// Heaven never ends a Computer on its own and never stops a quiet one, so the janitor ends each at its deadline, and the
// lifetime cap is a day. A Computer's name is held by the account for 12 hours after its delete (A: delete).
//
// Measured on heaven.dev (2026-12-02): a create from the box image's tag runs in under 20 s; a create sent again under
// its Idempotency-Key answers the first's operation; a name the account or another holds answers 409 conflict; a
// deleted Computer reads deleting, then 404 not_found within seconds; SSH by its name lands as root, on amd64, where
// root makes a network namespace (unshare -n) and the one TCP listener is the platform's sshd on port 22.
import { createHash, randomUUID } from "node:crypto";
import { connect as tcp } from "node:net";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { boxImageRef } from "./box-image.js";
import { HEAVEN } from "./descriptors/heaven.js";
import { show } from "./drift.js";
import { proxyFor, tunnelThrough } from "./env-proxy.js";
import { type HostCall, HostError, type HostFacts, type Machine, type MachineHost, type MachineProcess, type MachineRequest } from "./host.js";
import { HostedProvider, type HostedOptions, NAME_LABEL } from "./hosted/provider.js";
import { orThrow } from "./hosted/process.js";
import { allPages, httpsBase, jsonOf, type Rest, type RestInit, rest } from "./hosted/rest.js";
import { HOST_KEY_PIN, pemOf, type Ssh2Module, SshExec, SshTunnelError, type SshTunnel } from "./hosted/ssh-exec.js";
import { dateOf } from "./hosted/values.js";
import type { ComputerSpec, Refusal } from "./provider.js";
import { type ComputerErrorCode, ok, type Result } from "./result.js";
import { vendorSdk } from "./vendor-sdk.js";

/** A Computer as Heaven answers it, in a listing (A: GET /v1/computer/) or in a read's computer.computer, as far as this host reads it. */
interface HeavenComputer {
	id?: string;
	name?: string;
	state?: string;
	tags?: string[];
	comment?: string;
	created_at?: string;
}

/** One Computer's read (A: GET /v1/computer/?computer=NAME): its state and message beside the Computer itself. */
interface HeavenRead {
	state?: string;
	state_message?: string;
	computer?: HeavenComputer;
}

/** The Heaven provider's options: the keys and ssh2, then the shared adapter's (HostedOptions). */
export interface HeavenProviderOptions extends HostedOptions {
	/** The legacy Pools account key. The caller passes it. Runtime project keys are rejected. */
	apiKey: string;
	/** The private half of an SSH key registered on the account, its contents (-----BEGIN ... PRIVATE KEY-----), never a path. */
	sshKey: string;
	/** The pool every Computer is made in and listed from, by name or id. */
	pool: string;
	/** The ssh2 package: the host's own, or anything with the same slice. */
	ssh2: Ssh2Module;
	/** The fetch every REST call goes through; default the global one. */
	fetch?: typeof fetch;
	/** The API's root; default https://heaven.dev. The SSH gateway is port 22 of its host. */
	apiUrl?: string;
	/** Where the SSH gateway is, when not port 22 of the API's host (a test's gateway on loopback). */
	ssh?: { host: string; port: number };
	/** The SSH gateway's host key, as OpenSSH's sha256 fingerprint; default the one heaven.dev publishes (HEAVEN_HOST_KEY). */
	hostKey?: string;
}

/** What create() takes: the provider's options, ssh2 optional (default the host's ssh2 package). */
export interface HeavenOptions extends Omit<HeavenProviderOptions, "ssh2"> {
	ssh2?: Ssh2Module;
}

export const DEFAULT_API_URL = "https://heaven.dev";
/** heaven.dev's SSH gateway's host key (https://pools.heaven.dev/docs/ssh, verify the host key): a gateway with another ends the handshake before the login. */
export const HEAVEN_HOST_KEY = "SHA256:Fn7e9Zl5/ECAnFgRbuP5FImqXidjTsfu4Ydsc9i1Gfw";
const SSH_PORT = 22;
const DAY_MS = 24 * 60 * 60_000;
const CALL_MS = 30_000;
const PAGE = 100;
/** How many Computers list reads at once: Heaven's listing answers no comment, so list reads each it keeps. */
const LIST_READS = 8;
/**
 * How long after its create a Computer's login the gateway refuses is tried again: the gateway learns who may reach a
 * Computer from its host's published access, which follows the create (unverified that it can trail the Computer's
 * running state).
 */
const DENIED_MS = 60_000;

/** The tag every Computer of this provider carries, which list asks for. */
export const LIST_TAG = "agentrun";
/** A: create, a comment of one line of at most 200 bytes. */
const COMMENT_PREFIX = "agentrun:";
/** The labels' first bytes, in the comment: 141 bytes are 188 characters of base64url, 197 bytes with the prefix. */
const COMMENT_PAYLOAD = 141;
/** At most 16 tags of 32 characters (Heaven's refusals); one is LIST_TAG. */
const LABEL_TAGS = 15;
/** One tag's bytes: 18 bytes are 29 characters of base32, 32 characters with ar and the part's hex digit. */
const TAG_PAYLOAD = 18;
const TAG_PART = /^ar([0-9a-e])([a-z2-7]{1,29})$/;
/** The most bytes a Computer's labels hold, as JSON deflated. */
export const LABEL_ROOM = COMMENT_PAYLOAD + LABEL_TAGS * TAG_PAYLOAD;
/** The most bytes a stored map inflates to. */
const LABELS_JSON_MAX = 1 << 20;
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** A: create, a name of 3 to 63 lowercase letters, digits and hyphens that starts and ends with a letter or digit. */
const NAME = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
/** An image: a registry reference, or an image or template Heaven holds (I), with nothing a shell or a URL reads otherwise (no scheme's //). */
const IMAGE = /^(?!.*\/\/)[A-Za-z0-9][A-Za-z0-9._\/:@+-]{0,511}$/;

function base32(bytes: Uint8Array): string {
	let out = "";
	let bits = 0;
	let value = 0;
	for (const byte of bytes) {
		value = ((value << 8) | byte) & 0xffff;
		bits += 8;
		while (bits >= 5) {
			out += BASE32[(value >>> (bits - 5)) & 31];
			bits -= 5;
		}
	}
	if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
	return out;
}

function unbase32(text: string): Uint8Array {
	const out: number[] = [];
	let bits = 0;
	let value = 0;
	for (const char of text) {
		value = ((value << 5) | BASE32.indexOf(char)) & 0xffff;
		bits += 5;
		if (bits >= 8) {
			out.push((value >>> (bits - 8)) & 0xff);
			bits -= 8;
		}
	}
	return Uint8Array.from(out);
}

/** A Computer's labels as Heaven keeps them: the comment and the tags beside LIST_TAG, or why they don't fit. */
export function storedLabels(labels: Record<string, string>): { comment: string; tags: string[] } | { problem: string } {
	const payload = deflateRawSync(Buffer.from(JSON.stringify(labels)));
	if (payload.length > LABEL_ROOM) return { problem: `its labels come to ${payload.length} bytes as JSON deflated, past the ${LABEL_ROOM} a Heaven Computer's comment and ${LABEL_TAGS} tags hold` };
	const tags: string[] = [];
	for (let at = COMMENT_PAYLOAD, part = 0; at < payload.length; at += TAG_PAYLOAD, part++) tags.push(`ar${part.toString(16)}${base32(payload.subarray(at, at + TAG_PAYLOAD))}`);
	return { comment: `${COMMENT_PREFIX}${payload.subarray(0, COMMENT_PAYLOAD).toString("base64url")}`, tags };
}

/** The labels storedLabels stored, exactly; undefined for a Computer whose comment holds none (not this provider's). */
export function labelsOf(comment: unknown, tags: unknown): Record<string, string> | undefined {
	if (typeof comment !== "string" || !comment.startsWith(COMMENT_PREFIX)) return undefined;
	const parts = new Map<number, Uint8Array>();
	for (const tag of Array.isArray(tags) ? tags : []) {
		const part = typeof tag === "string" ? TAG_PART.exec(tag) : null;
		if (part) parts.set(Number.parseInt(part[1] as string, 16), unbase32(part[2] as string));
	}
	const rest: Uint8Array[] = [];
	for (let part = 0; parts.has(part); part++) rest.push(parts.get(part) as Uint8Array);
	try {
		const map: unknown = JSON.parse(inflateRawSync(Buffer.concat([Buffer.from(comment.slice(COMMENT_PREFIX.length), "base64url"), ...rest]), { maxOutputLength: LABELS_JSON_MAX }).toString());
		return typeof map === "object" && map !== null && !Array.isArray(map) && Object.values(map).every((value) => typeof value === "string") ? (map as Record<string, string>) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Heaven's states (M: states) as the adapter's. A Computer on its way to running, or one Heaven is bringing
 * back (restarting, checking, degraded, moving, unknown), is starting; one stopped or paused, held for payment, or one
 * that kept failing or whose image failed, is stopped, kept with its disk until the janitor deletes it; deleting is gone.
 */
const STATES: Readonly<Record<string, Machine["state"]>> = {
	creating: "starting",
	preparing_image: "starting",
	starting: "starting",
	restarting: "starting",
	resetting: "starting",
	checking: "starting",
	degraded: "starting",
	moving: "starting",
	unknown: "starting",
	running: "running",
	stopping: "stopped",
	stopped: "stopped",
	paused: "stopped",
	held: "stopped",
	failed: "stopped",
	image_failed: "stopped",
	deleting: "gone",
};

/** A Computer as the adapter reads it, by its name; the state and message from the read when there is one. */
function machineOf(computer: HeavenComputer, read: HeavenRead = {}): Machine {
	const said = read.state ?? computer.state;
	const known = STATES[said ?? ""];
	const created = dateOf(computer.created_at);
	const why =
		known === undefined
			? `Heaven reads its state as ${show(said)}, which this provider does not know`
			: said === "failed" || said === "image_failed" || said === "held"
				? `Heaven reads it ${said}${read.state_message ? `: ${read.state_message}` : ""}`
				: undefined;
	return {
		id: computer.name as string,
		labels: labelsOf(computer.comment, computer.tags) ?? {},
		// One in a state this provider does not know is listed, so the janitor still ends it.
		state: known ?? "stopped",
		...(created ? { createdAt: created } : {}),
		...(why === undefined ? {} : { why }),
	};
}

/** A name held to Heaven's form before it reaches a URL: not_found else. */
function computerName(id: string): string {
	if (!NAME.test(id)) throw new HostError("not_found", `${JSON.stringify(id)} is not a Heaven Computer's name`);
	return id;
}

/** Heaven's error kinds (A: answers) whose meaning is the adapter's code whatever their status; conflict is left to the status (a create's 409 is exists). */
const KINDS: Readonly<Record<string, ComputerErrorCode>> = {
	not_found: "not_found",
	invalid: "invalid",
	unauthenticated: "denied",
	denied: "denied",
	payment_required: "limit",
	rate_limited: "limit",
	access_list_full: "limit",
};

/** ssh2 names the stage that failed (lib/client.js): the gateway refused the login, or the handshake timed out. */
function codeOf(error: unknown): ComputerErrorCode {
	if (error instanceof HostError) return error.code;
	const { level } = (error ?? {}) as { level?: unknown };
	if (level === "client-authentication") return "denied";
	if (level === "client-timeout") return "timeout";
	return "vendor";
}

/** The pool a key reaches, in words, for the sweep's scope: the key named by its sha256 prefix alone. */
export function poolOf(apiKey: string, pool: string, apiUrl: string = DEFAULT_API_URL): string {
	return `the Heaven pool ${pool} of the key sha256:${createHash("sha256").update(apiKey, "utf8").digest("hex").slice(0, 12)} at ${httpsBase(apiUrl, "the Heaven API URL")}`;
}

class HeavenHost implements MachineHost {
	readonly descriptor = HEAVEN;
	readonly facts: HostFacts = {
		daemon: "child",
		// A KVM virtual machine with its own kernel (libvirt and QEMU).
		isolation: "vm",
		lifetime: "janitor",
		maxLifetimeMs: DAY_MS,
		arch: "amd64",
		// The platform's sshd, on the Computer's private address, behind the gateway (measured: its one TCP listener).
		vendorAgentPorts: [SSH_PORT],
		// The box image has xfwm4: the apps an agent opens are framed and focused.
		windowManager: true,
	};
	readonly #apiKey: string;
	readonly #privateKey: string;
	readonly #pool: string;
	readonly #fetch: typeof fetch | undefined;
	readonly #apiUrl: string;
	readonly #api: Rest;
	readonly #ssh: SshExec;
	readonly #gateway: { host: string; port: number };
	/** Until when a refused login to a Computer this host made is tried again (DENIED_MS). */
	readonly #made = new Map<string, number>();

	constructor(options: { apiKey: string; privateKey: string; pool: string; ssh2: Ssh2Module; fetch?: typeof fetch; apiUrl: string; ssh?: { host: string; port: number }; hostKey: string }) {
		this.#apiKey = options.apiKey;
		this.#privateKey = options.privateKey;
		this.#pool = options.pool;
		this.#fetch = options.fetch;
		this.#apiUrl = options.apiUrl;
		this.#api = this.#client();
		this.#gateway = options.ssh ?? { host: new URL(options.apiUrl).hostname, port: SSH_PORT };
		// The username is the Computer's name, the key the account's: the API key never goes over SSH. The gateway's host key
		// is pinned, so a host posing as it reads no command, no daemon and no output.
		const { hostKey } = options;
		this.#ssh = new SshExec({
			ssh2: options.ssh2,
			pinned: true,
			loginOf: (id) => ({ username: id, privateKey: this.#privateKey, hostKey, secrets: [this.#apiKey] }),
			tunnelOf: () => this.#tunnel(),
			deniedUntil: (id) => this.#made.get(id) ?? 0,
		});
	}

	/** The API's client, with headers of one call's own beside the key (a lifecycle call's Idempotency-Key). */
	#client(headers: Record<string, string> = {}): Rest {
		return rest({
			base: this.#apiUrl,
			headers: () => ({ Authorization: `Bearer ${this.#apiKey}`, Accept: "application/json", ...headers }),
			vendor: HEAVEN.id,
			...(this.#fetch ? { fetch: this.#fetch } : {}),
			timeoutMs: CALL_MS,
			retry: { attempts: 3, baseMs: 500 },
			// Every refusal's body is {version, error: {kind, message}} (A: answers): a kind above is the adapter's whatever its status.
			explain: ({ status, bytes, what }) => {
				const error = (jsonOf(bytes) as { error?: { kind?: unknown; message?: unknown } } | null)?.error;
				const kind = typeof error?.kind === "string" ? error.kind : undefined;
				const code = kind === undefined ? undefined : KINDS[kind];
				const words = typeof error?.message === "string" ? error.message : "";
				return { ...(code ? { code } : {}), message: `${what} answered ${status}${kind ? ` ${kind}` : ""}${words ? `: ${words}` : ""}` };
			},
		});
	}

	async #call(method: string, path: string, ctx: HostCall, init: RestInit = {}, api: Rest = this.#api): Promise<{ status: number; body: unknown }> {
		const answer = orThrow(await api.call(method, api.url(path), { timeoutMs: ctx.timeoutMs, ...init }, ctx.signal));
		return { status: answer.status, body: jsonOf(answer.bytes) };
	}

	errorCode(error: unknown): ComputerErrorCode {
		return codeOf(error);
	}

	/**
	 * POST /v1/computer/create: the request's name in the pool, the image (a registry reference Heaven pulls), the size
	 * when the request names one, the tag agentrun and the labels in the comment and tags, and no wait. Its
	 * Idempotency-Key is this one request's, so a create sent again on no answer makes no second Computer. Heaven answers
	 * an operation at once; the adapter polls get while the Computer starts. A name the account or another holds answers
	 * 409, read as exists.
	 */
	async create(req: MachineRequest, ctx: HostCall): Promise<{ id: string }> {
		const name = computerName(req.name);
		const stored = storedLabels(req.labels);
		if ("problem" in stored) throw new HostError("refused", stored.problem);
		const body = {
			name,
			pool: this.#pool,
			image: req.image,
			tags: [LIST_TAG, ...stored.tags],
			comment: stored.comment,
			...(req.cpus === undefined ? {} : { cpu: String(req.cpus) }),
			...(req.memoryMb === undefined ? {} : { memory: `${req.memoryMb}MiB` }),
			wait: false,
		};
		const api = this.#client({ "Idempotency-Key": `agentrun-${name}-${req.backstopAt}` });
		this.#made.set(name, Date.now() + DENIED_MS);
		const { body: made } = await this.#call("POST", "/v1/computer/create", ctx, { json: body, retry: true, named: true }, api);
		const answered = (made as { data?: { name?: unknown } } | null)?.data?.name;
		if (answered !== name) throw new HostError("vendor", `POST /v1/computer/create answered the Computer ${show(answered)}, not ${name}`);
		return { id: name };
	}

	/** GET /v1/computer/?computer=NAME; a 404 is none. */
	async get(id: string, ctx: HostCall): Promise<Machine | undefined> {
		const query = new URLSearchParams({ computer: computerName(id) });
		const read = await this.#call("GET", `/v1/computer/?${query}`, ctx, { retry: true, accept: (status) => status === 404 || (status >= 200 && status < 300) });
		if (read.status === 404) return undefined;
		const one = (read.body as { data?: { computer?: HeavenRead } } | null)?.data?.computer;
		if (typeof one?.computer?.name !== "string") throw new HostError("vendor", `GET /v1/computer/?computer=${id} answered no Computer`);
		return machineOf(one.computer, one);
	}

	/**
	 * GET /v1/computer/ of the pool and the tag agentrun, every page; then each Computer is read by get, a few at a time,
	 * since the listing answers no comment, and one gone between the two is left out. A listing that asks for one name
	 * reads that Computer alone.
	 */
	async list(labels: Record<string, string>, ctx: HostCall): Promise<Machine[]> {
		const named = labels[NAME_LABEL];
		let names: string[];
		if (named !== undefined) names = NAME.test(named) ? [named] : [];
		else {
			const page = async (cursor?: string) => {
				const query = new URLSearchParams({ pool: this.#pool, tag: LIST_TAG, limit: String(PAGE), ...(cursor ? { after: cursor } : {}) });
				const { body } = await this.#call("GET", `/v1/computer/?${query}`, ctx, { retry: true });
				const data = (body as { data?: { computers?: HeavenComputer[]; next?: string } } | null)?.data;
				return ok({ items: data?.computers ?? [], ...(data?.next ? { next: data.next } : {}) });
			};
			names = orThrow(await allPages<HeavenComputer>(page, 1000, { vendor: HEAVEN.id, what: "GET /v1/computer/" }))
				.map((one) => one?.name)
				.filter((one): one is string => typeof one === "string" && NAME.test(one));
		}
		const machines: Machine[] = [];
		for (let at = 0; at < names.length; at += LIST_READS) {
			const reads = await Promise.all(names.slice(at, at + LIST_READS).map((one) => this.get(one, ctx)));
			for (const machine of reads) if (machine !== undefined) machines.push(machine);
		}
		return machines;
	}

	/**
	 * POST /v1/computer/delete of the name, under a fresh Idempotency-Key; a 404 is done (Heaven answers a Computer
	 * already being deleted with its one pending deletion). Then this host's SSH connections to it end.
	 */
	async delete(id: string, ctx: HostCall): Promise<void> {
		const name = computerName(id);
		try {
			const api = this.#client({ "Idempotency-Key": randomUUID() });
			await this.#call("POST", "/v1/computer/delete", ctx, { json: { computers: [name] }, retry: true, accept: (status) => status === 404 || (status >= 200 && status < 300) }, api);
		} finally {
			this.#ssh.closeAll(name);
			this.#made.delete(name);
		}
	}

	/** argv over SSH through Heaven's gateway (hosted/ssh-exec.ts), as the Computer's name with the account's key, landing as root. */
	async exec(id: string, argv: readonly string[], ctx: HostCall): Promise<MachineProcess> {
		return this.#ssh.exec(computerName(id), argv, ctx);
	}

	/** A TCP connection to the SSH gateway, through the proxy's CONNECT tunnel when one applies (env-proxy.ts). */
	#tunnel(): SshTunnel {
		const { host, port } = this.#gateway;
		const where = `${host}:${port}`;
		const proxy = proxyFor(new URL(`https://${host}:${port}`));
		const through = proxy && tunnelThrough(proxy, host, port);
		const socket = through ? through.socket : tcp(port, host);
		// ssh2 reads the socket's errors once it has it; this keeps one before then from being thrown.
		socket.on("error", () => {});
		const failed = (error: Error) => new SshTunnelError(`the SSH connection to ${where}${proxy ? ` through the proxy ${proxy.host}` : ""} failed to open: ${error.message}`);
		const opened = through
			? through.opened.catch((error: Error) => Promise.reject(failed(error)))
			: new Promise<void>((resolve, reject) => {
					socket.once("connect", resolve);
					socket.once("error", (error) => reject(failed(error)));
				});
		opened.catch(() => {});
		return { duplex: socket, opened, host: where };
	}

	/** An image is a registry reference or an image Heaven holds; a size is whole vCPUs and whole MiB, up to the pool's, which Heaven holds it to at create. */
	check(spec: Partial<ComputerSpec>): Refusal[] {
		const refusals: Refusal[] = [];
		if (typeof spec.image === "string" && !IMAGE.test(spec.image)) refusals.push({ field: "image", message: "an image is a container registry reference Heaven pulls, such as ghcr.io/owner/image:tag, or an image or template of Heaven's" });
		if (spec.cpus !== undefined && !(Number.isSafeInteger(spec.cpus) && spec.cpus >= 1)) refusals.push({ field: "cpus", message: "a Heaven Computer has a whole number of vCPUs, up to its pool's" });
		if (spec.memoryMb !== undefined && !(Number.isSafeInteger(spec.memoryMb) && spec.memoryMb >= 1)) refusals.push({ field: "memoryMb", message: "a Heaven Computer has a whole number of MiB of memory, up to its pool's" });
		return refusals;
	}
}

/**
 * A HeavenProvider from its options alone; it reads no environment. The keys are options.apiKey and options.sshKey and
 * the pool options.pool, nowhere else (serve passes its HEAVEN_API_KEY, HEAVEN_SSH_KEY and HEAVEN_POOL, the conformance
 * module what it reads), and ssh2 is the host's package unless given.
 */
export async function create(options: HeavenOptions): Promise<HeavenProvider> {
	const { ssh2: given, ...rest } = options ?? ({} as HeavenOptions);
	// ssh2 is CommonJS: its Client is a named export of the module, and of its default.
	const loaded = given ?? (await vendorSdk<Partial<Ssh2Module> & { default?: Ssh2Module }>(HEAVEN.label, "ssh2"));
	const ssh2 = typeof loaded.Client === "function" ? (loaded as Ssh2Module) : (loaded as { default?: Ssh2Module }).default;
	return new HeavenProvider({ ...rest, ssh2: ssh2 as Ssh2Module });
}

export const conformance = () => import("./conformance/heaven.js");

/** Computers that are Heaven Computers, on the shared adapter: a sandbox, or a desktop, from the box image. */
export class HeavenProvider extends HostedProvider {
	/**
	 * The provider contract's prepareImage (its descriptor declares it): the box image the release publishes, by its
	 * public registry tag (box-image.ts). No call: Heaven pulls a registry reference at the first create from it, so there
	 * is nothing to pull ahead of it, and onWait is never told.
	 */
	async prepareImage(): Promise<Result<string>> {
		return ok(boxImageRef());
	}

	constructor(options: HeavenProviderOptions) {
		const { apiKey, sshKey, pool, ssh2, fetch: fetcher, apiUrl = DEFAULT_API_URL, ssh, hostKey = HEAVEN_HOST_KEY, ...rest } = options ?? ({} as HeavenProviderOptions);
		if (typeof apiKey !== "string" || apiKey.trim() === "") throw new Error("options.apiKey, the Heaven API key, is required: the provider reads no environment, so the caller passes it");
		if (apiKey.trimStart().startsWith("hprj_")) throw new Error("The heaven provider requires a legacy Pools account key. A Heaven Runtime project key cannot access Computers.");
		const privateKey = typeof sshKey === "string" ? pemOf(sshKey) : undefined;
		if (privateKey === undefined) throw new Error("options.sshKey, the private half of an SSH key registered on the Heaven account, is required: its contents (-----BEGIN ... PRIVATE KEY-----), never a path");
		if (typeof pool !== "string" || pool.trim() === "") throw new Error("options.pool, the name or id of the Heaven pool the Computers are made in, is required");
		if (typeof (ssh2 as { Client?: unknown } | null)?.Client !== "function") throw new Error("options.ssh2 must be the ssh2 package (its Client class): the host installs it, as it does for Agent37 and Morph");
		if (fetcher !== undefined && typeof fetcher !== "function") throw new Error("options.fetch must be a function, as the global fetch is");
		if (ssh !== undefined && !(typeof ssh?.host === "string" && ssh.host !== "" && Number.isSafeInteger(ssh.port) && ssh.port > 0 && ssh.port < 65_536)) throw new Error("options.ssh is the SSH gateway's {host, port}");
		if (typeof hostKey !== "string" || !HOST_KEY_PIN.test(hostKey)) throw new Error("options.hostKey is the SSH gateway's host key as OpenSSH's sha256 fingerprint: SHA256: and 43 characters of unpadded base64");
		const api = httpsBase(apiUrl, "the Heaven API URL");
		super(new HeavenHost({ apiKey, privateKey, pool: pool.trim(), ssh2, ...(fetcher ? { fetch: fetcher } : {}), apiUrl: api, ...(ssh ? { ssh } : {}), hostKey }), rest);
	}
}
