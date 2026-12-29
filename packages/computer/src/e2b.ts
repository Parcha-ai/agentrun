// The E2B host: sandboxes from an E2B template, a desktop (kind desktop) or a plain Linux (kind linux), both from our box
// template by default (prepareImage, box-image.ts boxE2bTemplate), every call through E2B's JS SDK (the `e2b` package, this package's
// optional dependency), whose types it imports as types only (erased at build: nothing loads at import). E2B's envd starts every process the adapter runs, so computerd is a child: its
// upload goes through envd's file API and every command (install, init's start, the stdio bridge) is a background
// command as root. With connect "dial", create starts the box template's agentrun-dial once instead, and the machine
// dials the server: no upload, no bridge. The rest of the computer is the shared machine-host adapter's (./hosted/provider.ts). Every SDK fact
// used here is cited in the README's E2B section, from e2b@2.63.0 (dist/index.mjs) and e2b-dev/infra@ff3922213 (envd).
import type { Sandbox, SandboxInfo, SandboxOpts, Template } from "e2b";
import { type ImageSpec, canonicalSpec, imageEnvStep } from "./image-spec.js";
import { boxE2bTemplate } from "./box-image.js";
import { E2B } from "./descriptors/e2b.js";
import { DEADLINE_LABEL, show } from "./drift.js";
import { installedProxy, type ProxyEnv, proxyFor, proxyForDomain } from "./env-proxy.js";
import { createHash } from "node:crypto";
import { type HostCall, type HostDescriptor, HostError, type HostFacts, type ListedBake, type Machine, type MachineBake, type MachineHost, type MachineProcess, type MachineRequest } from "./host.js";
import { deadlineOf, HostedProvider, type HostedOptions, type HostedTimeouts, isoOf, MAX_LABEL, timeoutsOf } from "./hosted/provider.js";
import { httpsBase, type Rest, rest } from "./hosted/rest.js";
import { dialLaunch } from "./hosted/scripts.js";
import { connectOf } from "./descriptor.js";
import { dateOf, DOMAIN, isWhole, sizeRefusals } from "./hosted/values.js";
import { PassThrough } from "node:stream";
import type { ComputerSpec, PortOpen, Refusal } from "./provider.js";
import { type ComputerErrorCode, ok, type Result } from "./result.js";
import { vendorSdk } from "./vendor-sdk.js";

/**
 * What every SDK call is given: the key, the domain and the API URL explicitly, and debug false (index.mjs:1126-1152);
 * and the proxy the process installed into Node (env-proxy.ts): the SDK's fetch is its own undici Agent, which the
 * process-wide proxy doesn't reach, and it sends every call, the API's and each sandbox's envd's, through the one `proxy`
 * it is given. So it is given that one unless its NO_PROXY exempts the whole domain (proxyForDomain).
 * The SDK's types below are `import type`: erased at build, so nothing loads the SDK from here and the published types
 * name none of it (e2b is only an optional dependency).
 */
export interface E2BConnectionOptions {
	apiKey: string;
	domain: string;
	apiUrl: string;
	debug: false;
	httpVersion: "1.1";
	proxy?: string;
	requestTimeoutMs?: number;
	signal?: AbortSignal;
}

/** The SDK's Sandbox class, the host's own `e2b` package's. Held as the SDK's type inside; the published type is `object`. */
export type E2BSandboxClass = object;
type SdkSandboxClass = typeof Sandbox;
/** The SDK's Template, the host's own `e2b` package's, for a spec's build: held as the SDK's type inside, `object` published. */
export type E2BTemplateClass = object;
type SdkTemplate = typeof Template;

/**
 * envd's Process.Start stream as exec reads it. A hand-typed slice: the SDK keeps Commands.rpc protected and exports
 * none of the process proto types (ProcessEvent, StartRequest), so there is nothing to `import type`. Not exported.
 */
interface ProcessEvent {
	event:
		| { case: "start"; value: { pid: number } }
		| { case: "data"; value: { output: { case: "stdout" | "stderr" | "pty"; value: Uint8Array } | { case: undefined; value?: undefined } } }
		| { case: "end"; value: { exitCode: number; exited: boolean; status: string; error?: string } }
		| { case: "keepalive"; value: object }
		| { case: undefined; value?: undefined };
}
interface ProcessRpc {
	start(
		request: { process: { cmd: string; args: string[]; envs: Record<string, string> }; stdin: boolean },
		options: { headers: Record<string, string>; signal: AbortSignal; timeoutMs: number },
	): AsyncIterable<{ event?: ProcessEvent }>;
}

/** The E2B provider's options: the key and the SDK, then the shared adapter's (HostedOptions). */
export interface E2BProviderOptions extends Omit<HostedOptions, "maxLifetimeMs"> {
	/** The E2B API key. The caller passes it; this provider never reads it from the environment or puts it in a computer. */
	apiKey: string;
	/** The SDK's Sandbox class: the host's `e2b` package's. */
	Sandbox: E2BSandboxClass;
	/** The SDK's Template, which builds a caller's image from a spec (buildImage); none, and it builds none. */
	Template?: E2BTemplateClass;
	/**
	 * E2B's domain, or that of a cloud that speaks E2B's API (serve's AGENTRUN_E2B_DOMAIN): each sandbox's envd is under it,
	 * and the API is https://api.<domain> unless apiUrl names another. Default e2b.app.
	 */
	domain?: string;
	/** The API's URL, for a cloud whose API is not https://api.<domain> (serve's AGENTRUN_E2B_API_URL): https, no login, query or fragment. */
	apiUrl?: string;
	/** The template prepareImage() answers, in place of the box template (serve's AGENTRUN_E2B_TEMPLATE): an E2B template's name or id. */
	template?: string;
	/** desktop (default): a template with an X server, started through the daemon; linux: no screen. */
	kind?: "desktop" | "linux";
	/** The longest lifetime check takes: E2B Hobby's 1 h by default, Pro's 24 h at most. */
	maxLifetimeMs?: number;
	timeouts?: Partial<HostedTimeouts>;
	/**
	 * exec (default): the daemon goes in through envd's file API and each connection is a bridge through envd's process
	 * stream. dial: create starts the box template's agentrun-dial once, and the machine dials the server (options.dial),
	 * which every connection goes over.
	 */
	connect?: "exec" | "dial";
	/** The fetch of the two calls the SDK has no method for (a snapshot's template by its name, then the template, for its age); global fetch by default. */
	fetch?: typeof fetch;
}

/**
 * What create() takes: the provider's options, the SDK's Sandbox class optional (default the host's e2b package's).
 * Not SandboxOpts, which is the SDK's own Sandbox.create options.
 */
export interface E2BOptions extends Omit<E2BProviderOptions, "Sandbox"> {
	/** The SDK's Sandbox class; the e2b package's by default. */
	Sandbox?: E2BSandboxClass;
}

/**
 * A cloud that speaks E2B's API and envd's, but whose timer is an idle window rather than an end (a Cube cluster's,
 * cube.ts): E2B's host with its own descriptor, where the janitor ends each machine at its deadline label. Its sandboxes
 * are made and reconnected with that timer off (timeout -1), since a bridge sits silent for minutes and the window would
 * end the machine under it. Its API keeps no label change, so the deadline can't move (no extend). Nothing of E2B's
 * snapshots or template builds is used: the cloud's own differ (no bake, no buildImage).
 */
export interface E2BCompatible {
	descriptor: HostDescriptor;
	/** The longest the janitor lets a machine live, with no vendor cap above it. */
	maxLifetimeMs: number;
	arch: "amd64" | "arm64";
	/**
	 * The provider's configured cap, at most maxLifetimeMs: the one the janitor's sweep reads a deadline against
	 * (capabilities().maxLifetimeMs), so an unknown machine's deadline is read the same way here (machineOf).
	 */
	sweepCapMs?: number;
}

const DEFAULT_DOMAIN = "e2b.app";
/** The timeout, in ms, that the SDK sends as -1 seconds (timeoutToSeconds, index.mjs:502-504): a compatible cloud's "never". */
const NEVER_MS = -1_000;

/** The server's name for the setting that fills `option` (its descriptor's key), for words that name what to fix. */
const settingName = (option: string): string => E2B.keys.find((key) => key.option === option)?.name ?? option;

/**
 * The connection options every SDK call is given: the API at apiUrl when given, else https://api.<domain>. Exported for
 * the test that hands them to the real SDK. The SDK sends every call through its one proxy, so it is given one unless
 * NO_PROXY exempts the whole domain (proxyForDomain) and a given API URL's host too.
 */
export function connectionOptions({ apiKey, domain, apiUrl }: { apiKey: string; domain: string; apiUrl?: string }, env: ProxyEnv = installedProxy()): E2BConnectionOptions {
	const proxy = proxyForDomain(domain, env) ?? (apiUrl === undefined ? undefined : proxyFor(new URL(apiUrl), env));
	// HTTP/1.1 alone: when an idle HTTP/2 session times out, the SDK's undici client throws on a stream no one listens to,
	// and that unhandled 'error' ends the whole process (index.mjs buildDispatchedFetch, allowH2 unless httpVersion "1.1").
	return { apiKey, domain, apiUrl: apiUrl ?? `https://api.${domain}`, debug: false, httpVersion: "1.1", ...(proxy ? { proxy: proxy.href } : {}) };
}

/**
 * The SDK takes sandboxUrl from E2B_SANDBOX_URL when it is given none (index.mjs:1152, 1183-1185), and no option can
 * clear it: it would send every envd call (the upload, commands, the bridge) there. So the provider refuses to start
 * while it is set in process.env, which the SDK reads. This read is a guard and not a setting, one of the library's two
 * touches of the environment (README, Settings); it only reads, and writes nothing. Exported for every provider over
 * E2B's SDK (cube.ts), which the variable misleads the same way.
 */
export function ambientProblem(label = "E2B"): string | undefined {
	if (process.env.E2B_SANDBOX_URL) {
		return `the ${label} provider refuses to start while E2B_SANDBOX_URL is set: the SDK would send every call into a sandbox there. Unset it`;
	}
	return undefined;
}

/**
 * An E2BProvider from its options alone; it reads no environment but the guard ambientProblem keeps. The key is
 * options.apiKey and nowhere else (serve passes its E2B_API_KEY, the conformance module the key it reads), and the
 * SDK's Sandbox class is the host's e2b package's unless given. Throws in words when an option is missing or wrong,
 * never echoing the key.
 */
export async function create(options: E2BOptions): Promise<E2BProvider> {
	const { Sandbox: given, Template: givenTemplate, ...rest } = options ?? ({} as E2BOptions);
	// The package's Template with its Sandbox alone: a caller's own Sandbox (a test's) builds with the Template it gives.
	const sdk = given === undefined ? await vendorSdk<{ Sandbox: E2BSandboxClass; Template?: E2BTemplateClass }>(E2B.label, "e2b") : undefined;
	const Template = givenTemplate ?? sdk?.Template;
	return new E2BProvider({ ...rest, Sandbox: given ?? sdk!.Sandbox, ...(Template === undefined ? {} : { Template }) });
}

/** The conformance CLI's module for E2B: its live switch, the run's 30-minute cap, its template and the drifted twin. */
export const conformance = () => import("./conformance/e2b.js");

const TEMPLATE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
/** The timeout create gave E2B, in ms: E2B's own end, startedAt plus this, until extend moves it. */
const TIMEOUT_LABEL = "agentrun.computer.timeout-ms";
/** E2B Hobby's longest sandbox: 1 h (index.d.mts:10169-10172). */
const HOBBY_MAX_MS = 60 * 60_000;
/** E2B Pro's: 24 h. */
const PRO_MAX_MS = 24 * 60 * 60_000;
const MAX_PAGES = 100;
const PAGE = 100;
/** E2B's end, read back, is its start plus the timeout create gave it, to the second it rounds to (index.mjs:502-504). */
const END_SLACK_MS = 2_000;
const PUBLIC =
	"publicStream is no longer an option: an E2B computer never takes public traffic, which would open every port in it to anyone with its address, and its screen is streamed through agentrun, never a vendor URL";
/** envd's port in the sandbox (e2b@2.63.0 dist/index.mjs:1213, ConnectionConfig.envdPort). */
const ENVD_PORT = 49983;
/** envd's user for a process: root, as the SDK's authenticationHeader writes it (index.mjs:1896-1900). */
const ROOT = `Basic ${Buffer.from("root:").toString("base64")}`;
/** envd sends a keepalive event this often on a process stream, as the SDK asks (index.mjs:923, 5141). */
const KEEPALIVE_HEADER = "Keepalive-Ping-Interval";
const KEEPALIVE_S = "50";
/** The Connect codes envd's process calls answer (connectrpc Code), as this provider's codes. */
const CONNECT_CODES: Record<number, ComputerErrorCode> = { 1: "aborted", 3: "invalid", 4: "timeout", 5: "not_found", 7: "denied", 8: "limit", 16: "denied" };
/** What create makes root's alone in every E2B computer, before anything else (HostFacts.rootOnly). */
const ROOT_ONLY: readonly string[] = ["/usr/local", "/usr/bin/envd", "/etc/inittab"];
/** Root's command, as envd starts it: /bin/sh by its path, no login shell, the argv as its own words. */
const ROOT_SHELL = "/bin/sh";
const ROOT_SHELL_ARGS = ["-c", 'exec "$@"', "sh"];
/** The PATH root's command runs with: the system's directories alone, none of /usr/local. */
const ROOT_PATH = "/usr/sbin:/usr/bin:/sbin:/bin";
/** Where a dial machine's launch leaves what it and agentrun-dial write, root's alone: no exec reads it back. */
const DIAL_LOG = "/run/agentrun-dial.log";
/**
 * A dial machine's launch, root's command with boot env: E2B runs a template's start command once, at the template's
 * build, and snapshots it running, so it never sees a create's env (docs.e2b.dev/template/start-ready-command). So
 * create starts agentrun-dial itself (dialLaunch), the URL in the boot env.
 */
const DIAL_LAUNCH = ["-c", [`umask 077; exec >>${DIAL_LOG} 2>&1 </dev/null`, dialLaunch({ rootOnly: ROOT_ONLY })].join("\n")];


/** The SDK names its errors (index.mjs:86-360); Connect's carry a code. */
function codeOf(error: unknown): ComputerErrorCode {
	const name = (error as { name?: unknown } | null)?.name;
	if (name === "SandboxNotFoundError" || name === "NotFoundError" || name === "FileNotFoundError") return "not_found";
	if (name === "AuthenticationError") return "denied";
	if (name === "InvalidArgumentError" || name === "TemplateError") return "invalid";
	if (name === "RateLimitError" || name === "NotEnoughSpaceError") return "limit";
	if (name === "SandboxUnreachableError") return "timeout";
	// envd's process stream, called through the SDK's Connect client (exec), throws Connect's own errors.
	if (name === "ConnectError") return CONNECT_CODES[(error as { code?: unknown }).code as number] ?? "vendor";
	return "vendor";
}

/** E2B's end as create set it: its start plus the timeout create gave, by E2B's clock; undefined when unread. */
function createdEnd({ metadata, startedAt }: { metadata: Record<string, string>; startedAt: Date }): number | undefined {
	const timeout = Number(metadata[TIMEOUT_LABEL]);
	const start = dateOf(startedAt)?.getTime();
	return isWhole(timeout) && timeout > 0 && start !== undefined ? start + timeout : undefined;
}

/** The earliest end a moved timer gives E2B: a second past create's end and its rounding, so deadlineOf reads it as moved. */
const clearOf = (created: number) => created + END_SLACK_MS + 1_000;

/** Clock skew a deadline may carry past now + maxLifetimeMs before the janitor counts it unreadable (its SKEW_MS). */
const SKEW_MS = 60_000;

/** Whether a machine's deadline is ahead and readable, as the janitor's sweep reads one: a later one it would end. */
function dueAhead(labels: Record<string, string>, maxLifetimeMs: number): boolean {
	const time = deadlineOf({ labels })?.getTime() ?? Number.NaN;
	const now = Date.now();
	return !Number.isNaN(time) && time > now && time <= now + maxLifetimeMs + SKEW_MS;
}

/**
 * A sandbox as the adapter reads a machine, from getInfo or the listing alike: E2B's state (a paused one is stopped), its
 * start, its end. E2B keeps no metadata change, so once an extend moved its timer clear of create's end (extend), the
 * deadline label reads that end, up to the most the computer may live: a restarted provider reads the extend all the same.
 * A compatible cloud's (`janitorMs`, its maxLifetimeMs: the janitor ends its machines) has no end of the vendor's: its
 * timer is off. Its "unknown" (Cube's: still creating, or a node it can't read for now, as well as a main process that
 * exited) is never gone, since a machine read gone is one the janitor no longer ends, and nothing else would. While its
 * deadline is ahead it is starting, so create waits on a machine still booting. Once the sweep would end it (its
 * deadline passed, or missing or unreadable, as the janitor reads one) it is stopped: provider.list() keeps only running
 * and stopped machines, and the sweep deletes from that list, so the machine stays where the sweep finds it, and
 * stopped is never ready.
 */
function machineOf(info: SandboxInfo, janitorMs?: number): Machine {
	const janitor = janitorMs !== undefined;
	const labels = { ...(info.metadata ?? {}) };
	const end = janitor ? undefined : dateOf(info.endAt);
	const created = janitor ? undefined : createdEnd({ metadata: labels, startedAt: info.startedAt });
	// An end within END_SLACK_MS of create's is create's own, rounded: a moved timer never leaves E2B's end there (clearOf).
	if (end !== undefined && created !== undefined && end.getTime() > created + END_SLACK_MS && isoOf(labels[DEADLINE_LABEL]) !== undefined) {
		const most = isoOf(labels[MAX_LABEL])?.getTime() ?? Number.POSITIVE_INFINITY;
		labels[DEADLINE_LABEL] = new Date(Math.min(end.getTime(), most)).toISOString();
	}
	const started = dateOf(info.startedAt);
	// The SDK types E2B's two states; a compatible cloud's answer may carry others, read as they are.
	const vendorState: string = info.state;
	const unknown = janitor && dueAhead(labels, janitorMs) ? "starting" : "stopped";
	const state = vendorState === "running" ? "running" : vendorState === "paused" ? "stopped" : janitor && vendorState === "unknown" ? unknown : "gone";
	// What E2B says the sandbox was given (SandboxInfo's cpuCount and memoryMB), where it says it; E2B's answer has no disk.
	const [cpus, memoryMb] = [positive(info.cpuCount), positive(info.memoryMB)];
	const resources = { ...(cpus === undefined ? {} : { cpus }), ...(memoryMb === undefined ? {} : { memoryMb }) };
	return { id: info.sandboxId, labels, state, ...(started ? { createdAt: started } : {}), ...(end ? { endsAt: end } : {}), ...(Object.keys(resources).length > 0 ? { resources } : {}) };
}

/** A positive finite figure of a vendor's answer, else undefined: never guessed. */
const positive = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined);

/** One chunk of the SDK's output into a stream, unless the stream has ended. */
const push = (stream: PassThrough, data: Uint8Array) => void (stream.writableEnded || stream.write(data));

/** A built template's size, the box template's (box/build-e2b.mjs): its sandboxes have it, as E2B's create takes no other. */
const E2B_BUILD_CPUS = 2;
const E2B_BUILD_MEMORY_MB = 4096;
/** The least time between two of a build's log lines said as its progress. */
const E2B_BUILD_SAY_MS = 10_000;

/** A snapshot's name as a bake names it: its team (`team/`) and its tag (`:default`) aside. */
const bareName = (full: string): string => full.replace(/:[^:/]*$/, "").split("/").at(-1) ?? full;
/** The most pages of E2B's snapshots a sweep's listing reads (MachineBake.images). */
const SNAPSHOT_PAGES = 50;

/**
 * E2B's sandboxes as a MachineHost (./host.ts); with `compatible`, a cloud that speaks E2B's API whose timer is an idle
 * window (E2BCompatible): exported for that cloud's provider (cube.ts).
 */
export class E2BHost implements MachineHost {
	readonly descriptor: HostDescriptor = E2B;
	readonly facts: HostFacts;
	/** connect exec alone: a dial host has neither (HostFacts.connect). */
	readonly exec?: MachineHost["exec"];
	readonly upload?: MachineHost["upload"];
	/** E2B's own alone: a compatible cloud keeps no label change, so its deadline can't move. */
	readonly extend?: MachineHost["extend"];
	readonly #Sandbox: SdkSandboxClass;
	readonly #connection: E2BConnectionOptions;
	readonly #requestMs: number;
	/** E2B's API over fetch, the key in its X-API-KEY header as the SDK sends it: for a snapshot's template alone (#lastUse). */
	readonly #rest: Rest;
	/** Each sandbox create or connect gave, by id, for envd's commands and files: let go of at its delete. */
	readonly #sandboxes = new Map<string, Sandbox>();
	/** A compatible cloud's: the janitor ends its machines, and its timer is off (E2BCompatible). */
	readonly #janitor: boolean;
	/** The cap a compatible cloud's deadline is read against, when #janitor, as the janitor reads it (machineOf). */
	readonly #janitorMs: number | undefined;

	constructor(Sandbox: E2BSandboxClass, connection: E2BConnectionOptions, requestMs: number, connect: "exec" | "dial", fetcher: typeof fetch, TemplateSdk?: E2BTemplateClass, compatible?: E2BCompatible) {
		this.#Sandbox = Sandbox as SdkSandboxClass;
		if (compatible) this.descriptor = compatible.descriptor;
		this.#janitor = compatible !== undefined;
		this.#janitorMs = compatible ? (compatible.sweepCapMs ?? compatible.maxLifetimeMs) : undefined;
		const templates = TemplateSdk as Partial<Pick<SdkTemplate, "build" | "exists">> | undefined;
		// A caller's image from a spec, where the SDK's Template builds one: exec alone, as a dial machine's start is the box
		// template's agentrun-dial. E2B's alone: a compatible cloud builds its templates its own way.
		if (!compatible && connect === "exec" && typeof TemplateSdk === "function" && typeof templates?.build === "function" && typeof templates.exists === "function") {
			const builder = TemplateSdk as SdkTemplate;
			this.buildImage = (spec, name, say, ctx) => this.#buildImage(builder, spec, name, say, ctx);
			this.hasImage = (name, ctx) => builder.exists(name, this.#api(ctx.timeoutMs, ctx.signal));
		}
		this.#connection = connection;
		this.#requestMs = requestMs;
		this.#rest = rest({ base: connection.apiUrl, headers: () => ({ "X-API-KEY": connection.apiKey, Accept: "application/json" }), vendor: this.descriptor.id, fetch: fetcher, timeoutMs: requestMs });
		this.facts = {
			daemon: "child",
			isolation: "microvm",
			lifetime: compatible ? "janitor" : "vendor",
			maxLifetimeMs: compatible?.maxLifetimeMs ?? PRO_MAX_MS,
			arch: compatible?.arch ?? "amd64",
			vendorAgentPorts: [ENVD_PORT],
			// The box template has xfwm4 (box/install.sh's desktop step), as E2B Desktop's has: the apps an agent opens are framed and focused.
			windowManager: true,
			// System paths whose permissions E2B's template build sets wider than root's, on its templates and ours alike: the
			// adapter's step on exec, the launch's on dial (DIAL_LAUNCH).
			rootOnly: ROOT_ONLY,
			...(connect === "dial" ? { connect } : {}),
		};
		if (connect === "exec") {
			this.exec = (id, argv, ctx) => this.#exec(id, argv, ctx);
			this.upload = (id, path, bytes, ctx) => this.#upload(id, path, bytes, ctx);
		}
		if (!compatible) this.extend = (id, end, ctx) => this.#extend(id, end, ctx);
		// Snapshots where the SDK has them (e2b 2.x's Sandbox.createSnapshot and deleteSnapshot), scoped to the key's
		// account: a hash of the API and the key, never the key itself.
		// listSnapshots, where the SDK has it, finds a bake's image by its name after a restart (MachineBake.find).
		// E2B's alone: a bake's sweep reads each snapshot's age through E2B's template aliases (#lastUse), which a compatible
		// cloud may answer in another shape (Cube's lacks the aliases field).
		const sdk = this.#Sandbox as Partial<Pick<SdkSandboxClass, "createSnapshot" | "deleteSnapshot" | "listSnapshots">>;
		if (!compatible && connect === "exec" && typeof sdk.createSnapshot === "function" && typeof sdk.deleteSnapshot === "function") {
			this.bake = {
				scope: createHash("sha256").update(`e2b\n${connection.domain}\n${connection.apiUrl}\n${connection.apiKey}`).digest("hex"),
				snapshot: (id, name, ctx) => this.#snapshot(id, name, ctx),
				// E2B keeps a snapshot until it is deleted: images lists the old builds' for the adapter to delete (MachineBake.images).
				...(typeof sdk.listSnapshots === "function"
					? { find: (name: string, ctx: HostCall) => this.#findSnapshot(name, ctx), images: (prefix: string, ctx: HostCall) => this.#listedSnapshots(prefix, ctx) }
					: {}),
				forget: async (image, ctx) => {
					await this.#Sandbox.deleteSnapshot(image, this.#api(ctx.timeoutMs, ctx.signal));
				},
			};
		}
	}

	/**
	 * A bake's image by its name (MachineBake.find): listSnapshots asked for that name, and the snapshot one of whose
	 * names is it, its team (`team/`) and tag (`:default`) aside. E2B keeps one template per name: a bake of the same name
	 * again builds over it, never beside it.
	 */
	async #findSnapshot(name: string, ctx: HostCall): Promise<{ image: string } | undefined> {
		const { signal, ...api } = this.#api(ctx.timeoutMs, ctx.signal);
		const items = await this.#Sandbox.listSnapshots({ ...api, name }).nextItems(signal ? { signal } : {});
		const found = items.find((one) => one.names.some((full) => bareName(full) === name));
		return found === undefined ? undefined : { image: found.snapshotId };
	}

	/**
	 * This key's snapshots whose names start with prefix (MachineBake.images), their team and tag aside: listSnapshots
	 * page by page (E2B lists the key's team's alone), each with the id the listing answered (team/name:tag, what
	 * deleteSnapshot takes) and its last use, read by #lastUse from the name it listed. A listing past SNAPSHOT_PAGES
	 * pages fails: none is deleted.
	 */
	async #listedSnapshots(prefix: string, ctx: HostCall): Promise<ListedBake[]> {
		const { signal, ...api } = this.#api(ctx.timeoutMs, ctx.signal);
		const pages = this.#Sandbox.listSnapshots(api);
		const listed: { image: string; name: string; full: string }[] = [];
		for (let page = 0; pages.hasNext; page++) {
			if (page === SNAPSHOT_PAGES) throw new HostError("vendor", `E2B's listing of snapshots ran past ${SNAPSHOT_PAGES} pages`);
			for (const { snapshotId, names } of await pages.nextItems(signal ? { signal } : {})) {
				const full = names.find((one) => bareName(one).startsWith(prefix));
				if (full !== undefined) listed.push({ image: snapshotId, name: bareName(full), full });
			}
		}
		const read: ListedBake[] = [];
		for (const { image, name, full } of listed) {
			const lastUsedAt = await this.#lastUse(full, ctx);
			read.push({ image, name, ...(lastUsedAt === undefined ? {} : { lastUsedAt }) });
		}
		return read;
	}

	/**
	 * A snapshot's last use, from its template (two calls the SDK has no method for): the template's id by the name the
	 * listing gave (GET /templates/aliases/{team/name}), then the template (GET /templates/{templateID}; it takes no
	 * snapshot id, team/name:tag, and answers 404). Its lastSpawnedAt, else its createdAt: live on 12-03, a sandbox made
	 * from a snapshot left lastSpawnedAt null and spawnCount 0, so in practice a snapshot's age counts from its making.
	 * updatedAt is no use of it. None when the answer has neither. A refusal throws.
	 */
	async #lastUse(full: string, ctx: HostCall): Promise<Date | undefined> {
		const alias = await this.#rest.json("GET", this.#rest.url(`/templates/aliases/${encodeURIComponent(full)}`), { timeoutMs: ctx.timeoutMs }, ctx.signal);
		if (!alias.ok) throw new HostError(alias.error.code, alias.error.message);
		const { templateID } = (alias.value ?? {}) as { templateID?: unknown };
		if (typeof templateID !== "string" || templateID === "") throw new HostError("vendor", `E2B named no template for the snapshot ${full}`);
		const answer = await this.#rest.json("GET", this.#rest.url(`/templates/${encodeURIComponent(templateID)}`), { timeoutMs: ctx.timeoutMs }, ctx.signal);
		if (!answer.ok) throw new HostError(answer.error.code, answer.error.message);
		const template = (answer.value ?? {}) as Record<string, unknown>;
		for (const field of ["lastSpawnedAt", "createdAt"]) {
			const at = typeof template[field] === "string" ? dateOf(template[field]) : undefined;
			if (at !== undefined) return at;
		}
		return undefined;
	}

	readonly bake?: MachineBake;

	/**
	 * The seed as a snapshot (Sandbox.createSnapshot), which Sandbox.create takes as its template: full, memory and disk,
	 * so a sandbox made from it resumes in ms where a filesystem snapshot cold-boots. Nothing of ours runs in the seed when
	 * it is taken (provider.ts #seed: the daemon installed and read back, init never started, every command exited), so
	 * a resume starts none: init and computerd start in each sandbox after its create, new processes. The clones share
	 * the seed's kernel memory, its boot_id too (README, E2B). The mode is said, never the SDK's default. The name is the bake's own (account, image and daemon build): a bake of it
	 * again, after a restart that found none, builds over that template, so E2B keeps one per name whatever the restarts.
	 */
	async #snapshot(id: string, name: string, ctx: HostCall): Promise<{ image: string }> {
		const info = await this.#Sandbox.createSnapshot(id, { ...this.#api(ctx.timeoutMs, ctx.signal), name, mode: "full" });
		return { image: info.snapshotId };
	}

	errorCode(error: unknown): ComputerErrorCode {
		return codeOf(error);
	}

	/** The connection options with a bound and, when given, the caller's signal. */
	#api(ms: number, signal?: AbortSignal): E2BConnectionOptions {
		return { ...this.#connection, requestTimeoutMs: ms, ...(signal ? { signal } : {}) };
	}

	/** connect exec, with the SDK's Template alone: a caller's image E2B builds from a spec (MachineHost.buildImage). */
	readonly buildImage?: MachineHost["buildImage"];
	/** With buildImage: whether E2B still holds the template it built (Template.exists; MachineHost.hasImage). */
	readonly hasImage?: MachineHost["hasImage"];

	/**
	 * A caller's image built by E2B (MachineHost.buildImage): the template `name` (the spec's digest's) FROM its ref, its
	 * env set (setEnvs), each step run as root (runCmd), at the box template's size (box/build-e2b.mjs: 2 vCPUs, 4096
	 * MiB), as Template.build makes it and waits for. A template E2B holds under the name already is the answer, with no
	 * build. Answers the name, which a create starts from. E2B's build log is many lines: one is said every
	 * E2B_BUILD_SAY_MS at most, as its progress.
	 */
	async #buildImage(Templates: SdkTemplate, spec: ImageSpec, name: string, say: (words: string) => void, ctx: HostCall): Promise<string> {
		const { from, build, env } = canonicalSpec(spec);
		// setEnvs sets each value as it is, where a Dockerfile's ENV (Modal's, Daytona's) expands $NAME from the base image.
		const expands = env.filter(([, value]) => value.includes("$")).map(([key]) => key);
		if (expands.length > 0) throw new HostError("unsupported", `E2B sets an image's env as given, so ${expands.join(", ")} would hold a literal $ where the spec means a variable: write each value whole (PATH=/x:/usr/local/bin:/usr/bin:/bin), or start it on Modal or Daytona`);
		const api = this.#api(ctx.timeoutMs, ctx.signal);
		if (await Templates.exists(name, api)) return name;
		let template = Templates().fromImage(from);
		if (env.length > 0) template = template.setEnvs(Object.fromEntries(env)).runCmd(imageEnvStep(spec)!, { user: "root" });
		if (build.length > 0) template = template.runCmd(build, { user: "root" });
		say(`E2B builds ${name} FROM ${from}${build.length === 0 ? "" : ` with ${build.length} step${build.length === 1 ? "" : "s"}`}`);
		let saidAt = Date.now();
		const onBuildLogs = (entry: { message?: unknown }) => {
			if (Date.now() - saidAt < E2B_BUILD_SAY_MS || typeof entry?.message !== "string" || entry.message.trim() === "") return;
			saidAt = Date.now();
			say(`E2B's build of ${name}: ${entry.message.trim().slice(0, 200)}`);
		};
		await Templates.build(template, name, { ...api, cpuCount: E2B_BUILD_CPUS, memoryMB: E2B_BUILD_MEMORY_MB, onBuildLogs });
		return name;
	}

	/** An E2B template is a name or id: letters, digits and ._:/- (no shell word, no path out); its size is the template's. */
	check(spec: Partial<ComputerSpec>): Refusal[] {
		const { label } = this.descriptor;
		const refusals = sizeRefusals(spec, this.#janitor ? `a ${label} computer` : "an E2B computer", "template");
		if (typeof spec.image === "string" && spec.image !== "" && !TEMPLATE.test(spec.image)) {
			const message = this.#janitor
				? `an image is the name or id of a ${label} template`
				: `an image is the name or id of an E2B template, such as "${boxE2bTemplate()}" (the box template) or "desktop" (E2B Desktop)`;
			refusals.push({ field: "image", message });
		}
		return refusals;
	}

	/**
	 * Sandbox.create with the lifetime as its timeout in the whole seconds E2B takes (index.mjs:502-504), recorded in a
	 * label for its end's arithmetic; no internet access unless the adapter asks egress (an Archil computer's root, or the
	 * egress proxy of a network open or a list), no
	 * public traffic (a project's default may let it in: E2B docs, network/restrict-public-access), and kill at the
	 * timeout, never a pause that keeps the computer (index.mjs:5674-5699). A compatible cloud's timer is an idle window:
	 * off (NEVER_MS), and no timeout label, since the janitor ends the machine at its deadline label.
	 */
	async create(req: MachineRequest, ctx: HostCall): Promise<{ id: string }> {
		const timeoutMs = this.#janitor ? NEVER_MS : Math.ceil(req.lifetimeMs / 1000) * 1000;
		const options: SandboxOpts = {
			...this.#api(ctx.timeoutMs),
			timeoutMs,
			metadata: this.#janitor ? { ...req.labels } : { ...req.labels, [TIMEOUT_LABEL]: String(timeoutMs) },
			envs: {},
			allowInternetAccess: req.egress,
			network: { allowPublicTraffic: false },
			lifecycle: { onTimeout: "kill" },
		};
		const sandbox = await this.#Sandbox.create(req.image, options);
		this.#sandboxes.set(sandbox.sandboxId, sandbox);
		// A dial machine's launch: the boot env goes to agentrun-dial's process alone, never to the sandbox's envs, which
		// envd gives every process it starts. The stream is let go of once envd started it: the process runs on
		// (docs.e2b.dev/commands/background; the SDK's CommandHandle.disconnect, index.mjs:2760-2774).
		// A launch that fails leaves a sandbox made: it is deleted by its id before the failure goes up, so a failure whose
		// code reads as a create that made nothing (envd's not_found) never leaves one running. Where that delete fails too,
		// the failure is the vendor's, which the adapter reads as a create that may have made a machine, and sweeps by name.
		if (req.boot !== undefined) {
			try {
				(await this.#process(sandbox, DIAL_LAUNCH, req.boot.env, false, ctx)).stream.abort();
			} catch (error) {
				const deleted = await this.delete(sandbox.sandboxId, { timeoutMs: ctx.timeoutMs }).then(
					() => true,
					() => false,
				);
				if (deleted) throw error;
				throw new HostError("vendor", `${error instanceof Error ? error.message : String(error)}; the sandbox ${sandbox.sandboxId} it made could not be deleted`);
			}
		}
		return { id: sandbox.sandboxId };
	}

	/** getInfo; a sandbox E2B does not have (SandboxNotFoundError, index.mjs:5431) is not_found, which the adapter reads as none. */
	async get(id: string, ctx: HostCall): Promise<Machine | undefined> {
		return machineOf(await this.#Sandbox.getInfo(id, this.#api(ctx.timeoutMs, ctx.signal)), this.#janitorMs);
	}

	/**
	 * Every sandbox E2B lists with these metadata pairs (running and paused, index.d.mts:10289), all pages within
	 * ctx.timeoutMs, each as getInfo reads it (the listing carries its end too).
	 */
	async list(labels: Record<string, string>, ctx: HostCall): Promise<Machine[]> {
		const until = Date.now() + ctx.timeoutMs;
		const left = () => Math.max(1, Math.min(this.#requestMs, until - Date.now()));
		const paginator = this.#Sandbox.list({ ...this.#connection, requestTimeoutMs: this.#requestMs, query: { metadata: labels }, limit: PAGE });
		const found = new Map<string, SandboxInfo>();
		for (let page = 0; paginator.hasNext; page++) {
			if (page >= MAX_PAGES) throw new Error(`Sandbox.list ran past ${MAX_PAGES} pages`);
			const items = await paginator.nextItems({ requestTimeoutMs: left(), ...(ctx.signal ? { signal: ctx.signal } : {}) });
			if (!Array.isArray(items)) throw new Error("Sandbox.list: a page that is not a list of sandboxes");
			for (const sb of items) if (typeof sb?.sandboxId === "string") found.set(sb.sandboxId, sb);
		}
		return [...found.values()].map((info) => machineOf(info, this.#janitorMs));
	}

	/** Sandbox.kill, never signalled: a kill that cleans up after an abort must outlive it. */
	async delete(id: string, ctx: HostCall): Promise<void> {
		this.#sandboxes.delete(id);
		await this.#Sandbox.kill(id, this.#api(ctx.timeoutMs));
	}

	/**
	 * A connected Sandbox for envd's commands and files: the one create gave, or Sandbox.connect, whose timeout is a
	 * little under what is left: E2B moves a running sandbox's timer only to a longer one (index.d.mts:10250-10255), so
	 * connecting never moves the end. The adapter connects only to a sandbox it read running: connect resumes a paused one.
	 * A compatible cloud's connect takes its timer off again (NEVER_MS; Cube's -1 is no expiry), and there is no end to read.
	 */
	async #sandbox(id: string, ctx: HostCall): Promise<Sandbox> {
		const known = this.#sandboxes.get(id);
		if (known !== undefined) return known;
		let timeoutMs = NEVER_MS;
		if (!this.#janitor) {
			const info = await this.#Sandbox.getInfo(id, this.#api(ctx.timeoutMs, ctx.signal));
			const left = info.endAt instanceof Date ? info.endAt.getTime() - Date.now() : 0;
			timeoutMs = Math.max(1_000, Math.floor(left / 1000) * 1000 - 2_000);
		}
		const sandbox = await this.#Sandbox.connect(id, { ...this.#api(ctx.timeoutMs, ctx.signal), timeoutMs });
		this.#sandboxes.set(id, sandbox);
		return sandbox;
	}

	/** files.write as root (index.mjs:2332-2435); connect exec alone. */
	async #upload(id: string, path: string, bytes: Uint8Array, ctx: HostCall): Promise<void> {
		const sandbox = await this.#sandbox(id, ctx);
		const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
		await sandbox.files.write(path, buffer, { user: "root", requestTimeoutMs: ctx.timeoutMs, ...(ctx.signal ? { signal: ctx.signal } : {}) });
	}

	/**
	 * A process as root through envd's Process.Start stream, the call commands.run makes (index.mjs:5123-5146) without its
	 * login shell: /bin/sh by its path runs the argv as its own words, with PATH the system's directories alone, root by the
	 * Basic header (authenticationHeader, index.mjs:1896-1900), and envd's keepalive every 50 s. Its stdout and stderr are the bytes each data event carries, passed on as they come: commands.run would
	 * decode them as UTF-8 text first. No deadline on the stream (timeoutMs 0, which the Connect transport reads as none,
	 * connect-web connect-transport.js:145-150), so envd never ends it (start.go:39-44); the start alone is bounded by
	 * ctx. Writes go one sendStdin at a time, in order; end is closeStdin; kill SIGKILLs it and lets go of its stream.
	 */
	async #exec(id: string, argv: readonly string[], ctx: HostCall): Promise<MachineProcess> {
		const sandbox = await this.#sandbox(id, ctx);
		const out = new PassThrough();
		const err = new PassThrough();
		const requestTimeoutMs = this.#requestMs;
		const { pid, events, stream } = await this.#process(sandbox, [...ROOT_SHELL_ARGS, ...argv], {}, true, ctx);
		const exited = (async () => {
			let code = -1;
			try {
				for (;;) {
					const next = await events.next();
					if (next.done) break;
					const event = next.value.event?.event;
					if (event?.case === "data") {
						const { output } = event.value;
						if (output.case === "stdout") push(out, output.value);
						else if (output.case === "stderr") push(err, output.value);
					} else if (event?.case === "end") {
						code = event.value.exitCode;
						break;
					}
				}
			} catch {
				// A stream that broke, or one kill let go of: no exit code was read.
			}
			out.end();
			err.end();
			stream.abort();
			return code;
		})();
		return {
			stdout: out,
			stderr: err,
			write: (bytes) => sandbox.commands.sendStdin(pid, bytes, { requestTimeoutMs }),
			end: () => sandbox.commands.closeStdin(pid, { requestTimeoutMs }),
			wait: () => exited,
			kill: async () => {
				await sandbox.commands.kill(pid, { requestTimeoutMs }).catch(() => false);
				stream.abort();
				out.end();
				err.end();
			},
		};
	}

	/**
	 * Root's /bin/sh with args, started through envd's Process.Start stream, with PATH the system's directories and env
	 * over it: its pid once envd started it within ctx, its events after the start, and the stream's abort.
	 */
	async #process(sandbox: Sandbox, args: readonly string[], env: Record<string, string>, stdin: boolean, ctx: HostCall): Promise<{ pid: number; events: AsyncIterator<{ event?: ProcessEvent }>; stream: AbortController }> {
		const stream = new AbortController();
		const events = (sandbox.commands as unknown as { rpc: ProcessRpc }).rpc.start(
			{ process: { cmd: ROOT_SHELL, args: [...args], envs: { PATH: ROOT_PATH, ...env } }, stdin },
			{ headers: { Authorization: ROOT, [KEEPALIVE_HEADER]: KEEPALIVE_S }, signal: stream.signal, timeoutMs: 0 },
		)[Symbol.asyncIterator]();
		// The start, within ctx: a stream that gives no start event in time, or the caller's abort, is let go of.
		const startAbort = () => stream.abort(ctx.signal?.reason);
		ctx.signal?.addEventListener("abort", startAbort, { once: true });
		const startTimer = setTimeout(() => stream.abort(), ctx.timeoutMs);
		let pid: number;
		try {
			const first = await events.next();
			const event = first.done ? undefined : first.value.event?.event;
			if (event?.case !== "start") throw new Error(`envd's process stream began with ${event?.case ?? "nothing"}, not its start`);
			pid = event.value.pid;
		} catch (error) {
			const why = stream.signal.aborted ? (ctx.signal?.aborted ? "AbortError" : "TimeoutError") : undefined;
			stream.abort();
			if (why === undefined) throw error;
			throw Object.assign(new Error(why === "AbortError" ? "the exec was aborted before envd started it" : `envd did not start the process within ${ctx.timeoutMs / 1000} s`), { name: why });
		} finally {
			clearTimeout(startTimer);
			ctx.signal?.removeEventListener("abort", startAbort);
		}
		return { pid, events, stream };
	}

	/**
	 * The port's host on E2B's edge (Sandbox.getHost), https, and the sandbox's traffic token, which the edge takes as
	 * e2b-traffic-access-token: the sandbox is made with its public traffic off (create), so a request without it is
	 * refused. A sandbox E2B gave no token is one whose traffic is public: refused, never opened with no guard.
	 */
	async port(id: string, port: number, ctx: HostCall): Promise<PortOpen> {
		const sandbox = await this.#sandbox(id, ctx);
		const token = sandbox.trafficAccessToken;
		if (typeof token !== "string" || token === "") throw new HostError("refused", `${this.descriptor.label} gave ${id} no traffic token, so its ports would be public; none is opened`);
		return { url: `https://${sandbox.getHost(port)}`, auth: { type: "provider_token", header: "e2b-traffic-access-token", value: token } };
	}

	/**
	 * Moves E2B's timer (setTimeout, index.mjs:5529-5541) in the whole seconds E2B takes: up to clear create's end, so
	 * the end reads as moved (deadlineOf), and down at the most the computer may live (its max-deadline label), so E2B's
	 * timer never passes it by this machine's clock. A timer that would end before the deadline held now, or within
	 * create's rounding, is refused as limit, and nothing moves. E2B's alone (the constructor).
	 */
	async #extend(id: string, end: Date, ctx: HostCall): Promise<void> {
		const info = await this.#Sandbox.getInfo(id, this.#api(ctx.timeoutMs, ctx.signal));
		const machine = machineOf(info);
		const most = new Date(machine.labels[MAX_LABEL] ?? Number.NaN);
		if (Number.isNaN(most.getTime())) throw new HostError("refused", `${id}'s label ${MAX_LABEL} reads ${show(machine.labels[MAX_LABEL])}, so the most it may live is unknown; nothing moved`);
		const now = Date.now();
		const target = end.getTime();
		const created = createdEnd(info);
		const want = created === undefined ? target : Math.max(target, clearOf(created));
		const timerMs = Math.min(Math.ceil((want - now) / 1000) * 1000, Math.floor((most.getTime() - now) / 1000) * 1000);
		const vendorEnd = machine.endsAt?.getTime() ?? Number.NaN;
		const current = (deadlineOf(machine) ?? machine.endsAt)?.getTime() ?? now;
		const held = Number.isNaN(vendorEnd) ? current : Math.max(current, vendorEnd);
		const name = info.metadata?.["agentrun.computer.name"] ?? id;
		if (now + timerMs < held) {
			throw new HostError("limit", `no whole number of seconds E2B takes moves ${name}'s end from ${new Date(held).toISOString()} to ${end.toISOString()} without passing ${most.toISOString()}, the most this computer may live; nothing moved`);
		}
		if (created !== undefined && now + timerMs < clearOf(created)) {
			throw new HostError("limit", `${end.toISOString()} is within E2B's rounding of the end create gave ${name}, and moving E2B's end clear of it would pass ${most.toISOString()}, the most this computer may live`);
		}
		await this.#Sandbox.setTimeout(id, timerMs, this.#api(ctx.timeoutMs, ctx.signal));
	}
}

/**
 * Computers that are E2B sandboxes, on the shared adapter. A spec's image is an E2B template (its name or id). A server
 * starts every one, sandbox or desktop, from the template prepareImage() answers: by default the box template, the box
 * image (box/Dockerfile) with Archil's client and its root helper, Xvfb, xfwm4 and the desktop's apps, which the provider
 * starts through computerd (desktop.ts). Any other template, options.template's or a spec's, must carry what the
 * computer's kind needs.
 */
export class E2BProvider extends HostedProvider {
	/** The template options.template names, or undefined for the box template. */
	readonly #template: string | undefined;

	/**
	 * The provider contract's prepareImage (its descriptor declares it): the template options.template names, else the
	 * box template the release publishes, public under its E2B team (box-image.ts boxE2bTemplate), which any E2B account
	 * starts by that name. No call: E2B starts a template at create with nothing to pull ahead of it, so onWait is never
	 * told. A desktop starts from the same template as a sandbox: the kind is the provider's, not the image's.
	 */
	async prepareImage(): Promise<Result<string>> {
		return ok(this.#template ?? boxE2bTemplate());
	}

	constructor(options: E2BProviderOptions) {
		// A caller who still names the option is told it is gone, whatever its value: it once let public traffic in.
		if (typeof options === "object" && options !== null && Object.hasOwn(options, "publicStream")) throw new Error(PUBLIC);
		const { apiKey, Sandbox, Template: TemplateSdk, domain = DEFAULT_DOMAIN, apiUrl, template, kind = "desktop", maxLifetimeMs = HOBBY_MAX_MS, connect, fetch: fetcher, ...rest } = options;
		const via = connectOf(E2B, { connect });
		if (typeof apiKey !== "string" || apiKey === "") throw new Error("options.apiKey, the E2B API key, is required: the provider reads no environment, so the caller passes it");
		const lacks = ["create", "connect", "getInfo", "setTimeout", "kill", "list"].filter((name) => typeof (Sandbox as unknown as Record<string, unknown>)?.[name] !== "function");
		if (lacks.length > 0) throw new Error(`options.Sandbox must be the e2b SDK's Sandbox class; it lacks ${lacks.join(", ")}`);
		const ambient = ambientProblem();
		if (ambient) throw new Error(ambient);
		if (typeof domain !== "string" || !DOMAIN.test(domain)) throw new Error(`the E2B domain (${settingName("domain")}) must be a host name such as ${DEFAULT_DOMAIN}, not ${JSON.stringify(domain)}`);
		// The key goes to the API URL: https alone, and words that give its origin alone (httpsBase).
		const api = apiUrl === undefined ? undefined : httpsBase(String(apiUrl), `the E2B API URL (${settingName("apiUrl")})`);
		// Trimmed, as serve reads the same setting to select it (resolve-computer.ts registryHere, computer-deps.ts computerSpecOf).
		const named = typeof template === "string" ? template.trim() : template;
		if (named !== undefined && (typeof named !== "string" || !TEMPLATE.test(named))) {
			throw new Error(`the E2B template (${settingName("template")}) is the name or id of an E2B template, such as "${boxE2bTemplate()}" (the box template), not ${JSON.stringify(template)}`);
		}
		super(new E2BHost(Sandbox, connectionOptions({ apiKey, domain, ...(api === undefined ? {} : { apiUrl: api }) }), timeoutsOf(rest.timeouts).requestMs, via, fetcher ?? fetch, TemplateSdk), { ...rest, kind, maxLifetimeMs });
		this.#template = named;
	}
}
