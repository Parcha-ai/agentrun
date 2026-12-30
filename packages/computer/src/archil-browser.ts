// A browser that reaches the hosts of a list and nothing else: Chromium in an Archil sandbox of its own, made for one
// create and deleted at its release. The list holds twice. Archil's outbound rule (archil-rule.ts) is outside the sandbox,
// where no program in it can change it; the browser's own proxy (listed-browser/) is inside, and takes port 443 alone. A
// sandbox whose rule Archil does not read back exactly is deleted at its create, and refused at every use after it.
//
// A create, in order: the sandbox from the published image (browser-image.ts), with the rule from its first boot; Archil's
// answer that it runs and holds that rule; then the image's one command, given its settings on stdin. The sandbox resolves
// no name, so the settings carry the addresses this process looked up. Nothing half made is left: a create that fails
// deletes its sandbox and says so.
//
// The way in is a port of Archil's: its token is one lock, and the relay's own secret (listed-browser/devtools-relay.ts) is
// the second. That secret is derived from the API key and the sandbox's id, so it is stored nowhere, and any process that
// holds the key can connect. Both are headers of the CDP target, and are in no ref, list, error or report.
//
// Archil ends the sandbox at the browser's deadline (maxTtlSeconds, delete), the supervisor in it at the same time, and the
// janitor deletes what is left, by the deadline label.
import { createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";
import { readFileSync } from "node:fs";
import { type ArchilClass, ArchilHost, LostCreate, type SdkArchil, settingsProblem } from "./archil.js";
import { onlyHosts, readsAs } from "./archil-rule.js";
import {
	ATTEMPT_LABEL,
	boundedRelease,
	browserClient,
	browserHello,
	browserSpecRefusals,
	carries,
	cdpUrlProblem,
	convergedBrowser,
	CREATE_LABEL,
	createdOf,
	createUncertain,
	DEFAULT_CONFIRM,
	defaultSleep,
	idProblem,
	labelsProblem,
	newAttempt,
	RECOVER_MS,
	recoverCreate,
	type ReleaseConfirm,
	releaseConfirmed,
} from "./browser.js";
import { browserImageRef } from "./browser-image.js";
import { CreateRequests, endedWords, labelsDiffer, otherSpecWords } from "./create-requests.js";
import { ARCHIL_BROWSER } from "./descriptors/archil-browser.js";
import { BROWSER_IMAGE } from "./descriptors/shared.js";
import { checkAddress } from "./docker/egress-table.js";
import { COMPUTER_LABEL, DEADLINE_LABEL } from "./drift.js";
import { type HostCall, HostError, type Machine } from "./host.js";
import { NETWORK_LABEL, networkFormOf, networkOfForm } from "./hosted/network.js";
import { CALL_SLACK_MS, eachAtMost, hostCall, race, redact, runToExit, seconds } from "./hosted/process.js";
import { isPackedKey, PACKED_NAME, packLabels, unpackLabels } from "./hosted/values.js";
import { MAX_ADDRESSES, MAX_HOSTS } from "./listed-browser/config.js";
import { RELAY_HEADER, RELAY_PATH, RELAY_PORT } from "./listed-browser/devtools-relay.js";
import {
	type AttachedComputer,
	type CallContext,
	checkGpu,
	checkLifetime,
	type ComputerCapabilities,
	type ComputerConnection,
	type ComputerInfo,
	type ComputerProvider,
	type ComputerRef,
	type ComputerSpec,
	type CreateContext,
	type CreatedComputer,
	type ListContext,
	type NetworkPolicy,
	type NetworkSpec,
	type PortOpen,
	type Refusal,
	type ReleaseContext,
	type ReleaseHow,
	runLifetimeMs,
} from "./provider.js";
import { type ComputerError, failFor, ok, type Result } from "./result.js";
import { listTested } from "./test-connection.js";
import { vendorSdk } from "./vendor-sdk.js";

/** This module's failures: one with code vendor names this provider. */
const fail = failFor(ARCHIL_BROWSER.id);

const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const NAME = ARCHIL_BROWSER.label;
/** The domain every port of an Archil sandbox is on (docs.archil.com, sandbox ports): the CDP URL is held to it. */
const PORT_DOMAIN = "archil.app";
/** The image's one command, by its whole path: PATH's in a sandbox is the system's directories. */
const START = ["/usr/local/sbin/agentrun-browser", "start"];
/** Every sandbox's name: this, then the 12 hex of its request's name (computerNameFor). */
const NAME_PREFIX = "browser-";
/** A browser's size. A page of today's web runs in it, and a sandbox is billed by it. */
const SIZE = { cpus: 1, memoryMb: 2048 };
const MIN_LIFETIME_MS = 60_000;
const MAX_LIFETIME_MS = 6 * 60 * 60_000;
const VIEWPORT = { width: 1280, height: 800 };
/** The longest message a driver takes from this browser: a screenshot or a long page's text fits many times over. */
const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;
/** Each call's bound: one of Archil's, a create to a sandbox that runs, the start of the browser in it (its supervisor
 *  gives Chrome 45 s), the look-up of the list, and one request to the relay. */
const CALL_MS = 15_000;
const CREATE_MS = 120_000;
const START_MS = 60_000;
const RESOLVE_MS = 10_000;
const ASK_MS = 10_000;
/** The pause before a relay that did not answer as ours is asked again, with a new token. */
const ASK_AGAIN_MS = 500;
/** Look-ups at once: Node answers them on four threads. */
const LOOKUPS = 4;
/** What the relay answers an ordinary request that showed both locks' keys and asked for no socket: it runs, and is ours. */
const RELAY_ANSWERS = 400;

const SPEC_FIELDS = new Set(["image", "lifetimeMs", "network", "labels", "gpu", "browser"]);
const refOf = (id: string): ComputerRef => ({ id, name: id });

/** The IPv4 addresses of a host, as this process resolves it: an Archil sandbox has no IPv6. */
const lookedUp = async (host: string): Promise<string[]> => (await lookup(host, { all: true, family: 4 })).map(({ address }) => address);

/** What create() takes: the account's key, the region and the image, and the seams a test stands in. */
export interface ArchilBrowserOptions {
	/** The account's API key (ARCHIL_API_KEY). The caller passes it; this provider reads no environment. */
	apiKey: string;
	/** The region its sandboxes are in (the archilRegion setting), such as aws-us-east-1. */
	region: string;
	/** The SDK's Archil class; default the host's `disk` package's. */
	Archil?: ArchilClass;
	/** The public OCI image each sandbox starts from; default the published one of this release (browserImageRef). */
	image?: string;
	/** A host's IPv4 addresses; default this machine's own resolver. */
	resolve?: (host: string) => Promise<string[]>;
	/** Asks the relay whether it still answers. */
	fetch?: typeof fetch;
	confirm?: ReleaseConfirm;
	sleep?: (ms: number) => Promise<void>;
	/** How long, in all, a cleanup a create runs for itself may take. Default RECOVER_MS; the caller's signal never cuts it. */
	cleanupMs?: number;
}

/** An ArchilBrowserProvider from its options alone; it reads no environment. Throws in words, never echoing the key. */
export async function create(options: ArchilBrowserOptions): Promise<ArchilBrowserProvider> {
	settingsProblem(options ?? {});
	const Archil = options.Archil ?? (await vendorSdk<{ Archil: ArchilClass }>(NAME, "disk")).Archil;
	return new ArchilBrowserProvider({ ...options, Archil });
}

/** The conformance CLI's module: its live switch and settings. */
export const conformance = () => import("./conformance/archil-browser.js");

/** One of this provider's sandboxes, its labels unpacked. */
interface Browser {
	id: string;
	state: Machine["state"];
	/** What the caller labelled it, without this provider's own. */
	labels: Record<string, string>;
	/** The request it was made for, and the attempt that made it. */
	name: string;
	attempt: string | undefined;
	deadline: Date | undefined;
	/** The hosts its create listed; none where the label is not one a create writes. */
	hosts: string[] | undefined;
	createdAt?: Date;
}

/** Computers that are browsers in Archil sandboxes, each reaching the hosts of its list alone. */
export class ArchilBrowserProvider implements ComputerProvider {
	readonly id = "archil-browser";
	readonly version = VERSION;
	readonly #host: ArchilHost;
	readonly #apiKey: string;
	readonly #image: string | undefined;
	readonly #resolve: (host: string) => Promise<string[]>;
	readonly #fetch: typeof fetch;
	readonly #confirm: ReleaseConfirm;
	readonly #sleep: (ms: number) => Promise<void>;
	readonly #cleanupMs: number;
	readonly #requests = new CreateRequests();
	/** The browser each request's create answered, kept past its end: that request is refused exists then, never made again. */
	readonly #madeFor = new Map<string, string>();
	/** The way in to each browser's relay, by its id, once a token was made for it: a secret, in memory alone. */
	readonly #ports = new Map<string, PortOpen>();

	constructor({ apiKey, region, Archil, image, resolve = lookedUp, fetch: fetcher = fetch, confirm = DEFAULT_CONFIRM, sleep = defaultSleep, cleanupMs = RECOVER_MS }: ArchilBrowserOptions) {
		settingsProblem({ apiKey, region });
		if (typeof Archil !== "function") throw new Error("options.Archil must be the disk SDK's Archil class");
		this.#host = new ArchilHost(new (Archil as unknown as SdkArchil)({ apiKey, region }), { namePrefix: NAME_PREFIX, descriptor: ARCHIL_BROWSER });
		this.#apiKey = apiKey;
		this.#image = image;
		this.#resolve = resolve;
		this.#fetch = fetcher;
		this.#confirm = confirm;
		this.#sleep = sleep;
		this.#cleanupMs = cleanupMs;
	}

	capabilities(): ComputerCapabilities {
		return {
			kind: "browser",
			lifetime: "janitor",
			network: [...ARCHIL_BROWSER.network],
			allow: { domains: { max: MAX_HOSTS, ports: [443] }, mixed: false },
			isolation: "microvm",
			os: "linux",
			daemon: "none",
			groups: [...ARCHIL_BROWSER.capabilities[0].groups],
			maxLifetimeMs: MAX_LIFETIME_MS,
			release: ["delete"],
			browser: { timeout: "wall-clock", minLifetimeMs: MIN_LIFETIME_MS },
		};
	}

	/** A list of 1 to 64 exact names, a lifetime within the bounds, labels Archil has room for, and nothing a browser does not take. */
	check(spec: ComputerSpec): Refusal[] {
		const capabilities = this.capabilities();
		const given = (typeof spec === "object" && spec !== null ? spec : {}) as unknown as Record<string, unknown>;
		const refusals = browserSpecRefusals(given.browser, capabilities.browser ?? { timeout: "wall-clock" }, "sandboxed");
		const refuse = (field: string, message: string) => void refusals.push({ field, message });
		if (given.image !== BROWSER_IMAGE) refuse("image", `an ${NAME} runs the Chromium of its own image: image is "${BROWSER_IMAGE}", not ${JSON.stringify(given.image)}`);
		const lifetime = checkLifetime(given.lifetimeMs, capabilities);
		refusals.push(...lifetime);
		if (lifetime.length === 0 && (given.lifetimeMs as number) < MIN_LIFETIME_MS) refuse("lifetimeMs", `lifetimeMs is at least ${MIN_LIFETIME_MS} ms, a sandbox's shortest`);
		const list = listOf(given.network);
		if ("problem" in list) refuse("network", list.problem);
		const labels = given.labels === undefined ? undefined : labelsProblem(given.labels);
		if (labels !== undefined) refuse("labels", labels);
		else {
			const own = Object.keys(given.labels ?? {}).filter((key) => key === CREATE_LABEL || key === ATTEMPT_LABEL || key === COMPUTER_LABEL || key.startsWith(`${COMPUTER_LABEL}.`) || isPackedKey(key));
			for (const key of own) refuse("labels", `the label ${key} is the provider's own`);
			if (own.length === 0 && "hosts" in list) {
				// Its labels as a create packs them, with an attempt that deflates no better than a real one does.
				const packed = this.#packed((given.labels ?? {}) as Record<string, string>, list.hosts, new Date(), "0f5a3c96e1b87d24", `${NAME_PREFIX}000000000000`);
				if ("problem" in packed) refuse("labels", `${packed.problem}: give it fewer or shorter labels, or fewer hosts, which are kept there too`);
			}
		}
		refusals.push(...checkGpu(given.gpu, capabilities));
		for (const [field, value] of Object.entries(given)) if (!SPEC_FIELDS.has(field) && value !== undefined) refuse(field, `an ${NAME} does not take ${field}`);
		return refusals;
	}

	/**
	 * Makes a browser once per request (provider.md, Idempotent create). A request whose browser still answers gets that
	 * one, whichever process made it; one whose sandbox is there and whose browser does not answer (its create under way
	 * elsewhere, or dead) is refused exists.
	 */
	async create(spec: ComputerSpec, context: CreateContext): Promise<Result<CreatedComputer>> {
		const refusals = this.check(spec);
		return this.#requests.create(spec, context, {
			refuse: fail,
			...(refusals.length > 0 ? { refused: refusals.map(({ field, message }) => `${field}: ${message}`).join("; ") } : {}),
			make: async (request) => {
				const made = await this.#make(spec, `${NAME_PREFIX}${request.slice(request.indexOf("-") + 1)}`, request, context.signal);
				if (made.ok) this.#madeFor.set(request, made.value.id);
				return made;
			},
		});
	}

	/** Everything create does for a request: the browser that is there under its name, or a new one. */
	async #make(spec: ComputerSpec, name: string, request: string, signal?: AbortSignal): Promise<Result<CreatedComputer>> {
		if (signal?.aborted) return fail("aborted", "create was aborted before Archil was called");
		const hosts = hostsOf(spec.network);
		const [held, only] = await Promise.all([this.#named(name, signal), this.#addresses(hosts, signal)]);
		if (!held.ok) return held;
		const before = held.value.sort(oldestFirst)[0];
		if (before !== undefined) return this.#answered(spec, hosts, before, request, signal);
		if (this.#madeFor.has(request)) {
			this.#requests.end(request);
			return fail("exists", endedWords(request));
		}
		if (!only.ok) return only;

		const deadline = new Date(Date.now() + runLifetimeMs(spec));
		const attempt = newAttempt();
		const packed = this.#packed(spec.labels ?? {}, hosts, deadline, attempt, name);
		if ("problem" in packed) return fail("refused", `labels: ${packed.problem}`);
		// Bounded and cut off by the host itself, which deletes what Archil answers with after that; the race is for a
		// delete of its own that never ends.
		let lost = true;
		const making = this.#host
			.create({ name, image: this.#image ?? browserImageRef(), labels: packed.labels, lifetimeMs: runLifetimeMs(spec), backstopAt: deadline.toISOString(), egress: { only: hosts }, ...SIZE }, { timeoutMs: CREATE_MS, ...(signal ? { signal } : {}) })
			.then(
				(answer) => ((lost = false), answer),
				(error: unknown) => {
					lost = error instanceof LostCreate || (!(error instanceof HostError) && createUncertain(error));
					throw error;
				},
			);
		const made = this.#said(await race(this.#host, making, "making the browser's sandbox", 2 * CREATE_MS));
		if (!made.ok) {
			if (!lost) return made;
			// Archil may have made it though its answer never came: found by this attempt's own label and deleted.
			this.#requests.end(request);
			return fail(made.error.code, `${made.error.message}; ${await this.#recover(attempt)}`);
		}
		const { id } = made.value;

		const settings = JSON.stringify({ only: only.value, secret: this.#secretOf(id), deadline: deadline.toISOString(), window: spec.browser?.viewport ?? VIEWPORT });
		const [started, listed] = await Promise.all([this.#start(id, settings, signal), this.#named(name, signal)]);
		// A caller that stopped while the list was read is given no browser, as one that stopped before it ran.
		const running = started.ok && signal?.aborted ? fail("aborted", "create was aborted once its browser ran") : started;
		if (!running.ok) {
			this.#requests.end(request);
			return fail(running.error.code, `${running.error.message}; ${await this.#undo(id)}`);
		}
		// Another process may have made one for the same request in the same moment: every one of them keeps the oldest.
		const mine = { id, labels: {}, createdAt: new Date().toISOString() };
		const kept = listed.ok ? convergedBrowser(listed.value.map(heldOf), mine) : "mine";
		const older = kept === "mine" || !listed.ok ? undefined : listed.value.find((one) => one.id === kept.id);
		if (older !== undefined) {
			// One that is not deleted runs on beside the older: the create says so, and the request made again answers the older.
			const released = await this.#discard(id);
			if (!released.ok) return fail(released.error.code, `${request} keeps the browser ${older.id}, the older of its two, and the sandbox ${id} made for it was not deleted (${released.error.message}): it ends at its deadline`);
			return this.#answered(spec, hosts, older, request, signal);
		}
		this.#requests.made(request);
		return ok(refOf(id));
	}

	/** The browser there already under a request's name, as its create answers it. */
	async #answered(spec: ComputerSpec, hosts: string[], found: Browser, request: string, signal?: AbortSignal): Promise<Result<CreatedComputer>> {
		const differ = labelsDiffer(spec.labels ?? {}, found.labels, "read back");
		if (!sameHosts(found.hosts, hosts)) differ.push(`network: asked ${JSON.stringify({ allow: hosts })}, read back ${JSON.stringify(found.hosts === undefined ? "no list" : { allow: found.hosts })}`);
		if (differ.length > 0) return fail("exists", otherSpecWords(`${request} (browser ${found.id})`, "was made", differ));
		const live = await this.#live(found.id, signal);
		if (live.ok) return ok(refOf(found.id));
		if (live.error.code === "not_found" || live.error.code === "gone" || live.error.code === "not_ready") return fail("exists", `${endedWords(request)}, or its create is still under way elsewhere (${live.error.message})`);
		return live;
	}

	/** Each host with the public addresses the browser's proxy dials for it. A host with none fails the create: the browser could never reach it. */
	async #addresses(hosts: string[], signal?: AbortSignal): Promise<Result<{ host: string; addresses: string[] }[]>> {
		const resolving = eachAtMost(hosts, LOOKUPS, async (host) => {
			let found: string[];
			try {
				found = await this.#resolve(host);
			} catch (error) {
				const code = (error as { code?: unknown } | null)?.code;
				throw new HostError("refused", `${host} did not resolve${typeof code === "string" ? ` (${code})` : ""}`);
			}
			const addresses = [...new Set(found)].filter((address) => checkAddress(address, []).ok).slice(0, MAX_ADDRESSES);
			if (addresses.length === 0) throw new HostError("refused", `${host} has no public IPv4 address`);
			return { host, addresses };
		});
		return race(this.#host, resolving, "looking up the hosts it may reach", RESOLVE_MS, signal);
	}

	/** Runs the image's command once, which answers when Chrome does; the browser runs on after it. */
	async #start(id: string, settings: string, signal?: AbortSignal): Promise<Result<void>> {
		const what = "starting the browser in its sandbox";
		const ran = this.#said(await runToExit(this.#host, id, START, { stdin: [Buffer.from(settings)], ms: START_MS, ...(signal ? { signal } : {}), what }), id);
		if (!ran.ok) return ran;
		const { exitCode, stdout, stderr } = ran.value;
		let line: { ready?: unknown; port?: unknown; failed?: unknown } | null = null;
		try {
			line = JSON.parse(stdout.trim().split("\n")[0] ?? "");
		} catch {
			// No line of its own: its exit code and what it wrote say why.
		}
		if (exitCode === 0 && line?.ready === true && line.port === RELAY_PORT) return ok(undefined);
		const why = typeof line?.failed === "string" ? line.failed : `exit ${exitCode}: ${`${stdout} ${stderr}`.replace(/\s+/g, " ").trim()}`;
		// Cut only once its secrets are out: a part of one left at the cut would not be found.
		return fail("not_ready", `${what} failed: ${this.#redacted(why, id).slice(0, 300)}`);
	}

	/** A sandbox a create made and does not hand over, deleted under a bound of its own. */
	#discard(id: string): Promise<Result<void>> {
		return boundedRelease("browser", id, this.#cleanupMs, (bound) => this.#delete(id, bound));
	}

	/** What a create says of the sandbox it made and gives up on. */
	async #undo(id: string): Promise<string> {
		const released = await this.#discard(id);
		return released.ok ? "its sandbox was deleted" : `its sandbox ${id} was not deleted (${released.error.message}), and ends at its deadline`;
	}

	#recover(attempt: string): Promise<string> {
		const find = async (signal: AbortSignal): Promise<Result<string[]>> => {
			const found = await this.#browsers(signal);
			return found.ok ? ok(found.value.filter((one) => one.attempt === attempt && one.state !== "gone").map(({ id }) => id)) : found;
		};
		return recoverCreate("browser", find, (id, signal) => this.#delete(id, signal), this.#sleep, this.#cleanupMs);
	}

	/** Everything a sandbox's labels say, packed into the room Archil gives them. */
	#packed(labels: Record<string, string>, hosts: string[], deadline: Date, attempt: string, name: string) {
		const all = { ...labels, [DEADLINE_LABEL]: deadline.toISOString(), [NETWORK_LABEL]: networkFormOf({ allow: hosts }), [ATTEMPT_LABEL]: attempt };
		return packLabels(all, name, this.#host.facts.labels);
	}

	/** One of this provider's sandboxes from Archil's own read of it; undefined for any other of the account. */
	#browserOf(machine: Machine): Browser | undefined {
		const name = machine.labels[PACKED_NAME];
		const labels = name?.startsWith(NAME_PREFIX) ? unpackLabels(machine.labels) : undefined;
		if (name === undefined || labels === undefined) return undefined;
		const { [DEADLINE_LABEL]: at, [NETWORK_LABEL]: form, [ATTEMPT_LABEL]: attempt, ...rest } = labels;
		const deadline = new Date(at ?? "");
		const network = networkOfForm(form);
		return {
			id: machine.id,
			state: machine.state,
			labels: rest,
			name,
			attempt,
			deadline: Number.isNaN(deadline.getTime()) ? undefined : deadline,
			hosts: typeof network === "object" && "allow" in network ? network.allow : undefined,
			...(machine.createdAt === undefined ? {} : { createdAt: machine.createdAt }),
		};
	}

	/** Every sandbox of this provider's that Archil still lists, ended ones included. */
	async #browsers(signal?: AbortSignal): Promise<Result<Browser[]>> {
		const listed = await this.#call("listing the browsers", (ctx) => this.#host.list({}, ctx), signal);
		return listed.ok ? ok(listed.value.map((machine) => this.#browserOf(machine)).filter((one): one is Browser => one !== undefined)) : listed;
	}

	async #named(name: string, signal?: AbortSignal): Promise<Result<Browser[]>> {
		const all = await this.#browsers(signal);
		return all.ok ? ok(all.value.filter((one) => one.name === name && one.state !== "gone")) : all;
	}

	/**
	 * A browser as Archil reads it now, held to its list: not_found for none, gone for one that ended, not_ready for one
	 * whose sandbox still starts, and refused for one whose outbound rule is not exactly its list's, whatever the reason.
	 */
	async #read(id: unknown, signal?: AbortSignal): Promise<Result<Browser & { hosts: string[] }>> {
		const problem = idProblem(id, "browser");
		if (problem !== undefined) return fail("invalid", problem);
		const of = id as string;
		const [got, rule] = await Promise.all([this.#call(`reading ${of}`, (ctx) => this.#host.get(of, ctx), signal), this.#call(`reading the outbound rule of ${of}`, () => this.#host.network(of), signal)]);
		if (!got.ok) return got;
		const found = got.value === undefined ? undefined : this.#browserOf(got.value);
		if (found === undefined) return fail("not_found", `no ${NAME} has the id ${of}`);
		if (found.state === "starting") return fail("not_ready", `the sandbox of ${of} is still starting`);
		if (found.state !== "running") return fail("gone", `the browser ${of} has ended: its sandbox is ${found.state}`);
		if (!rule.ok) return rule;
		const { hosts } = found;
		if (hosts === undefined || !readsAs(rule.value, onlyHosts(hosts))) return fail("refused", `the browser ${of} is not handed over: Archil does not read its outbound rule back as its list of hosts`);
		return ok({ ...found, hosts });
	}

	/** A browser that runs, holds its list and answers, with the way in to it. */
	async #live(id: unknown, signal?: AbortSignal): Promise<Result<{ browser: Browser & { hosts: string[] }; port: PortOpen }>> {
		const read = await this.#read(id, signal);
		if (!read.ok) {
			if (read.error.code === "gone" || read.error.code === "not_found") this.#ports.delete(id as string);
			return read;
		}
		const browser = read.value;
		for (let again = false; ; again = true) {
			const port = await this.#port(browser, signal);
			if (!port.ok) return port;
			const status = await this.#ask(browser.id, port.value, signal);
			if (!status.ok) return status;
			if (status.value === RELAY_ANSWERS) return ok({ browser, port: port.value });
			// A token Archil no longer takes, or a relay that ended with its browser: a new token tells them apart.
			this.#ports.delete(browser.id);
			if (again) return fail("gone", `the browser ${browser.id} no longer answers in its sandbox (HTTP ${status.value})`);
			await this.#sleep(ASK_AGAIN_MS);
		}
	}

	/** The relay's port through Archil, open to the browser's deadline: made once, then held. */
	async #port({ id, deadline }: Browser, signal?: AbortSignal): Promise<Result<PortOpen>> {
		const held = this.#ports.get(id);
		if (held !== undefined) return ok(held);
		const left = (deadline?.getTime() ?? 0) - Date.now();
		if (left < 1_000) return fail("gone", `the browser ${id} is past its deadline`);
		const opened = await this.#call(`opening the port of ${id}`, (ctx) => this.#host.lasting.openPort(id, RELAY_PORT, left, ctx), signal);
		if (!opened.ok) return opened;
		const unusable = cdpUrlProblem(this.#cdpUrl(opened.value), NAME, PORT_DOMAIN);
		if (unusable !== undefined) return fail("vendor", `the browser ${id} is not handed over: ${unusable}`);
		this.#ports.set(id, opened.value);
		return opened;
	}

	#cdpUrl = ({ url }: PortOpen): string => `${url.replace(/^https:/, "wss:")}${RELAY_PATH}`;
	#headers = (id: string, { auth }: PortOpen): Record<string, string> => ({ [auth.header]: auth.value, [RELAY_HEADER]: this.#secretOf(id) });

	/** The HTTP status the relay, or Archil in front of it, answers an ordinary request with. No words here name the address. */
	async #ask(id: string, port: PortOpen, signal?: AbortSignal): Promise<Result<number>> {
		const bound = AbortSignal.timeout(ASK_MS);
		try {
			const answer = await this.#fetch(`${port.url}${RELAY_PATH}`, { headers: this.#headers(id, port), redirect: "manual", signal: signal ? AbortSignal.any([signal, bound]) : bound });
			await answer.body?.cancel().catch(() => undefined);
			return ok(answer.status);
		} catch {
			if (signal?.aborted) return fail("aborted", `asking whether the browser ${id} answers was aborted`);
			return bound.aborted ? fail("timeout", `the browser ${id} did not answer within ${seconds(ASK_MS)}`) : fail("vendor", `the browser ${id} could not be reached`);
		}
	}

	/** What a client of a browser's relay shows it. */
	#secretOf(id: string): string {
		return createHmac("sha256", this.#apiKey).update(`agentrun listed browser relay\0${id}`).digest("base64url");
	}

	/** One call of Archil's, bounded; a failure's words hold no secret. */
	async #call<T>(what: string, run: (ctx: HostCall) => Promise<T>, signal?: AbortSignal): Promise<Result<T>> {
		return this.#said(await hostCall(this.#host, what, run, CALL_MS, signal));
	}

	/** A result whose failure's words hold neither the API key nor, for a browser's own, the secret of its relay. */
	#said<T>(result: Result<T>, id?: string): Result<T> {
		if (result.ok) return result;
		return { ok: false, error: { ...(result.error as ComputerError), message: this.#redacted(result.error.message, id) } };
	}

	#redacted(words: string, id?: string): string {
		return redact(words, [this.#apiKey, id === undefined ? undefined : this.#secretOf(id)]);
	}

	async attach(ref: { id: string } | { labels: Record<string, string> }, { signal }: CallContext = {}): Promise<Result<AttachedComputer>> {
		const given = (typeof ref === "object" && ref !== null ? ref : {}) as { id?: unknown; labels?: unknown };
		if ((given.id === undefined) === (given.labels === undefined)) return fail("invalid", "attach takes { id } or { labels }, one of them");
		let id = given.id;
		if (id === undefined) {
			const listed = await this.list(given.labels as Record<string, string>, signal ? { signal } : {});
			if (!listed.ok) return listed;
			const running = listed.value.filter(({ state }) => state === "running");
			const words = JSON.stringify(given.labels);
			if (running.length === 0) return fail("not_found", `no running ${NAME} has the labels ${words}`);
			if (running.length > 1) return fail("invalid", `${running.length} ${NAME}s have the labels ${words}: ${running.map((one) => one.ref.id).join(", ")}`);
			id = running[0]?.ref.id;
		}
		const live = await this.#live(id, signal);
		if (!live.ok) return live;
		const { hosts, deadline } = live.value.browser;
		return ok({ ...refOf(live.value.browser.id), spec: { image: BROWSER_IMAGE, user: "unknown", network: { allow: hosts }, kind: "browser", ...(deadline === undefined ? {} : { deadline }) } });
	}

	/** Its network is the list its create wrote; attach and connect hold it to the rule Archil reads. */
	async list(labels: Record<string, string>, { signal, starting }: ListContext = {}): Promise<Result<ComputerInfo[]>> {
		const problem = labelsProblem(labels);
		if (problem !== undefined) return fail("invalid", problem);
		const all = await this.#browsers(signal);
		if (!all.ok) return all;
		return ok(
			all.value.flatMap(({ id, state, labels: held, deadline, hosts, createdAt }) =>
				state === "gone" || (state === "starting" && starting !== true) || !carries(held, labels)
					? []
					: [{ ref: refOf(id), labels: held, deadline, state, network: hosts === undefined ? { other: "no list its label says" } : { allow: hosts }, ...createdOf(createdAt?.toISOString()) }],
			),
		);
	}

	/** The list, as Archil's rule reads it now. It is fixed at create: any other is refused. */
	async network(ref: ComputerRef, policy?: NetworkSpec, { signal }: CallContext = {}): Promise<Result<NetworkPolicy>> {
		const read = await this.#read(ref?.id, signal);
		if (!read.ok) return read;
		const { hosts } = read.value;
		if (policy !== undefined) {
			const asked = listOf(policy);
			if ("problem" in asked || !sameHosts(asked.hosts, hosts)) return fail("refused", `an ${NAME}'s list of hosts is fixed when it is made; it cannot be set to ${JSON.stringify(policy)}`);
		}
		return ok({ allow: hosts });
	}

	/** The way to its DevTools: a URL that opens for no one without both headers, and a client that answers hello and ping. */
	async connect(ref: ComputerRef): Promise<Result<ComputerConnection>> {
		const live = await this.#live(ref?.id);
		if (!live.ok) return live;
		const { browser, port } = live.value;
		const hello = browserHello(VERSION, this.capabilities().groups);
		const client = browserClient(hello, async (signal) => {
			const now = await this.#live(browser.id, signal);
			if (now.ok) return ok(true);
			return now.error.code === "not_found" || now.error.code === "gone" ? ok(false) : now;
		});
		return ok({ client, hello, cdp: { url: this.#cdpUrl(port), headers: this.#headers(browser.id, port), maxMessageBytes: MAX_MESSAGE_BYTES }, close: async () => client.close() });
	}

	/** Deletes the browser's sandbox, and waits until Archil reads it as gone; one Archil no longer has is released. */
	async release(ref: ComputerRef, how: ReleaseHow, { signal, oneAttempt }: ReleaseContext = {}): Promise<Result<void>> {
		if (how !== "delete") return fail("refused", `an ${NAME} is released with "delete"; it cannot be stopped and kept, so ${String(how)} is refused and the browser is left as it is`);
		const problem = idProblem(ref?.id, "browser");
		if (problem !== undefined) return fail("invalid", problem);
		return this.#delete(ref.id, signal, oneAttempt);
	}

	/** Never of a sandbox that is not one of this provider's: an account holds others. */
	async #delete(id: string, signal?: AbortSignal, oneAttempt = false): Promise<Result<void>> {
		const get = () => this.#call(`reading ${id}`, (ctx) => this.#host.get(id, ctx), signal);
		const there = await get();
		if (!there.ok) return there;
		if (there.value !== undefined && this.#browserOf(there.value) === undefined) return fail("refused", `${id} is no ${NAME}'s sandbox, so it is left as it is`);
		const released = await releaseConfirmed({
			request: async () => {
				const deleted = await this.#call(`deleting ${id}`, (ctx) => this.#host.delete(id, ctx), signal);
				return deleted.ok ? ok("asked") : deleted;
			},
			running: async () => {
				const now = await get();
				return now.ok ? ok(now.value !== undefined && now.value.state !== "gone") : now;
			},
			confirm: this.#confirm,
			sleep: this.#sleep,
			oneAttempt,
			stillRunning: `the sandbox ${id} still runs after its delete`,
		});
		if (released.ok) this.#ports.delete(id);
		return released;
	}

	/** Settings' test: one listing, which makes nothing. */
	async testConnection(context: CallContext = {}): Promise<Result<{ detail: string }>> {
		return listTested(NAME, await this.list({}, context));
	}
}

const heldOf = ({ id, labels, createdAt }: Browser) => ({ id, labels, ...(createdAt === undefined ? {} : { createdAt: createdAt.toISOString() }) });
const oldestFirst = (a: Browser, b: Browser) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0) || a.id.localeCompare(b.id);
const sameHosts = (a: string[] | undefined, b: string[]) => a !== undefined && a.length === b.length && b.every((host) => a.includes(host));

/** A network as the list of hosts a browser may reach, or why it is none, in words. */
function listOf(network: unknown): { hosts: string[] } | { problem: string } {
	const allow = typeof network === "object" && network !== null && !Array.isArray(network) ? (network as { allow?: unknown }).allow : undefined;
	if (!Array.isArray(allow) || !allow.every((entry) => typeof entry === "string")) return { problem: `an ${NAME} reaches the hosts of a list alone: network is { allow: [exact host names] }, not ${JSON.stringify(network)}` };
	try {
		const hosts = onlyHosts(allow).allow;
		return hosts.length > MAX_HOSTS ? { problem: `an ${NAME}'s list holds at most ${MAX_HOSTS} hosts, not ${hosts.length}` } : { hosts };
	} catch (error) {
		return { problem: (error as Error).message };
	}
}

/** The hosts of a spec check() passed. */
function hostsOf(network: NetworkSpec): string[] {
	const list = listOf(network);
	if ("problem" in list) throw new TypeError(list.problem);
	return list.hosts;
}
