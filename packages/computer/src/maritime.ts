// The Maritime host: a Linux sandbox on a Maritime virtual machine, a micro-VM with its own kernel, over Maritime's REST
// API: the control plane (https://api.maritime.sh/v1, a Bearer API key) makes, reads, lists and ends VMs and the
// account's snapshots, and each VM's own data plane (its dataPlaneUrl, its secret in X-Maritime-Token) runs commands in
// it. Sources: O = Maritime's openapi.json, S = maritime-sdk 0.13.0 (Maritime's own client: SandboxData, Command,
// SavedSnapshot, its error body), D = maritime.sh/docs, L = the live account (11-30).
// A command's stdin is one string given at its start (S RunParams.stdin), which can't carry the stdio bridge, so this
// host has no exec: its VMs dial the server (facts.connect "dial"). A VM's `from` is a stock template or a snapshot the
// account saved: an OCI reference, the box image's public tag too, is 404 snapshot_not_found (L, whatever D images
// says). So a VM boots the box snapshot, which prepareImage() finds in the account by its hashes or builds once on
// `base` (MaritimeHost.boxSnapshot); it is named as the request's name with the labels as its metadata, as they are.
// Every data-plane command runs as the VM's `user`, uid 1000 (L), and RunParams has no user field (S), so a command
// that needs root runs through `sudo -n`, which `base` gives `user` for every command (L). box/install.sh purges sudo,
// so the build gives `user` back one command alone, agentrun-dial's launcher (ROOT_GRANT, which says why). Once the VM
// reads running, create starts `sudo -n` that launcher in a background command with the whole boot env as that
// command's env, and keeps the command's id here for dialLog, dialExit and redial. A VM keeps awake (keepAwake: Maritime counts no background command and no outbound call as activity, D; the
// default is a pause after 120 s idle, L) and ends at the request's backstop (timeLimitSeconds); the janitor ends it at
// its deadline first. The rest of the computer is the shared machine-host adapter's (./hosted/provider.ts).
//
// Measured (L, on `base`): amd64, Ubuntu 24.04 with systemd as PID 1 and apt, 12 GiB of disk; `sudo -n unshare -n`
// works, so root makes a network namespace; a snapshot saved from a running VM boots running, and DELETE takes a VM's id
// alone. Unverified until the live run: no vendor agent on a TCP port inside the VM; a background command's env reaches
// its process, and sudo keeps the boot env the grant names; install.sh's run under sudo, which it purges as it ends,
// answers install.sh's own exit; Maritime's data plane runs commands once `user` has left the group sudo; a VM from the snapshot at another size than the build VM's; metadata takes the
// adapter's keys (dots) and values as they are, with room for all of them; a name reused once its VM ended makes a new
// VM.
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { boxRecipeHash } from "./box-image.js";
import { MARITIME } from "./descriptors/maritime.js";
import { show } from "./drift.js";
import { BACKSTOP_MARGIN_MS, type HostCall, HostError, type HostFacts, type Machine, type MachineHost, type MachineRequest } from "./host.js";
import { codeOfError, orThrow, pause, seconds, statusOfError, withStatusOf } from "./hosted/process.js";
import { HostedProvider, type HostedOptions, mayHaveMade, timeoutsOf } from "./hosted/provider.js";
import { allPages, httpsBase, jsonOf, type Rest, type RestInit, rest } from "./hosted/rest.js";
import { dialLaunch } from "./hosted/scripts.js";
import { dateOf, isWhole } from "./hosted/values.js";
import type { ProviderNote } from "./mount-archil.js";
import type { CallContext, ComputerSpec, Refusal } from "./provider.js";
import { failFor, ok, type Result } from "./result.js";

/** The Maritime provider's options: the API key, then the shared adapter's (HostedOptions). */
export interface MaritimeProviderOptions extends Omit<HostedOptions, "kind" | "desktop"> {
	/** A Maritime API key with the sandboxes scope. The caller passes it; this provider never reads it from the environment. */
	apiKey: string;
	/** The API's root; default https://api.maritime.sh (S: MARITIME_API_URL's default). */
	apiUrl?: string;
	/** The fetch every call goes through, the data planes' too; default the global one. */
	fetch?: typeof fetch;
}

export async function create(options: MaritimeProviderOptions): Promise<MaritimeProvider> {
	return new MaritimeProvider(options);
}

export const conformance = () => import("./conformance/maritime.js");

export const DEFAULT_API_URL = "https://api.maritime.sh";

/**
 * The box image's snapshot name in the key's account: agentrun-box-<recipe hash>-<build hash>, the second the hash of
 * this build's own root step (BUILD_INSTALL: the grant and the dial launcher it bakes in), so a new recipe or a new
 * launch line is a new snapshot, never a stale one found by its name.
 */
export const boxMaritimeSnapshot = (): string => `agentrun-box-${boxRecipeHash()}-${createHash("sha256").update(BUILD_INSTALL.join("\0")).digest("hex").slice(0, 8)}`;

const fail = failFor(MARITIME.id);
/** Every computer's name starts with this (MachineRequest.name), so a listing asks for computers alone. */
const NAME_PREFIX = "computer-";
/** A VM's time limit is 60 s to 24 h (S CreateSandboxParams.timeLimitSeconds), which create sets to the backstop. */
const LEAST_LIMIT_S = 60;
const MOST_LIMIT_S = 24 * 60 * 60;
/** So the janitor's cap is a day less the backstop's margin: backstopAt is never past what the time limit holds. */
const MAX_LIFETIME_MS = MOST_LIMIT_S * 1000 - BACKSTOP_MARGIN_MS;
/** A listing's page, the most S allows, and the pages one listing reads at most. */
const PAGE = 100;
const MAX_PAGES = 100;
/** D limits: a VM's vCPUs and its memory, in whole GiB. */
const MOST_CPUS = 16;
const MOST_MEMORY_MB = 65_536;
/** A VM or command id as it reaches a URL: one path segment. */
const ID = /^[A-Za-z0-9_-]+$/;
/** A snapshot's name as this host takes one: a bare name, no OCI reference (no slash, no colon, no @). */
const SNAPSHOT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Maritime's stock templates (S CreateComputerParams.from): none holds agentrun-dial. */
const STOCK = new Set(["base", "code-interpreter", "desktop-linux"]);
/** The signals a killed command names (S Command.signal), as a shell's exit code reads them: 128 and the number. */
const SIGNALS: Readonly<Record<string, number>> = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };
/** The box build's base: Maritime's stock Ubuntu 24.04 with apt and systemd, whose `user` has passwordless sudo (L). */
const BUILD_BASE = "base";
/** The build VM's label, its value the box snapshot's name; and its name's start, never a computer's (NAME_PREFIX). */
const BUILD_LABEL = "agentrun-box-build";
const BUILD_PREFIX = "agentrun-box-build-";
/**
 * A build (the listings, the boot, the recipe, install.sh, the save), all of it, one deadline; the build VM's delete
 * after it, on its own bound; and the build VM's time limit, so one a crash or a failed delete left ends.
 */
const BUILD_MS = 45 * 60_000;
const CLEANUP_MS = 60_000;
const BUILD_TTL_S = 2 * 60 * 60;
/** One call of the build that answers at once. */
const BUILD_CALL_MS = 60_000;
/** The build's folder in its VM, the recipe's files in it. */
const BUILD_DIR = "/tmp/agentrun-box";
const RECIPE_FILES = ["install.sh", "agentrun-archil", "op"] as const;
/** How much of a failed build command's output its words keep: the end. */
const BUILD_WORDS = 300;
/**
 * The boot env's names (MachineRequest.boot.env) that sudo keeps when `user` runs agentrun-dial as root: sudo resets a
 * command's env by default (env_reset), and the token never goes on a command line, which every user may read in /proc.
 */
const BOOT_ENV = ["AGENTRUN_ATTACH_URL", "AGENTRUN_ATTACH_TOKEN", "AGENTRUN_ATTACH_EGRESS", "AGENTRUN_DAEMON_URL", "AGENTRUN_DAEMON_SHA256", "AGENTRUN_INIT_ARGS"];
/**
 * The one command the data plane's `user` may run as root: agentrun-dial's launch line (dialLaunch), no argument, in a
 * root-owned file. Create and redial run it as `sudo -n` it, the boot env as the command's env.
 */
const DIAL_LAUNCHER = "/usr/local/sbin/agentrun-maritime-dial";
const DIAL_LAUNCHER_TEXT = `#!/bin/sh\n${dialLaunch()}\n`;
/** The sudoers file the build writes: that one command for `user` alone, the boot env's names kept one by one. */
const GRANT_FILE = "/etc/sudoers.d/agentrun-maritime-dial";
const GRANT_TEXT = `Defaults:user env_keep += "${BOOT_ENV.join(" ")}"\nuser ALL=(root) NOPASSWD: ${DIAL_LAUNCHER} ""\n`;
/** A file's text as a root shell writes it: base64, which holds no quote, decoded into place. */
const written = (path: string, text: string): string => `printf %s '${Buffer.from(text).toString("base64")}' | base64 -d > ${path}.new && chown root:root ${path}.new`;
/**
 * Why root needs a grant at all: every data-plane command runs as the VM's `user`, uid 1000, and a command has no user
 * field (S RunParams, maritime-sdk 0.13.0 dist/index.d.ts:338-348; its body, dist/index.js:2877-2886, sends cmd, cwd,
 * env, stdin, background and timeoutSeconds alone), so agentrun-dial, which makes the network namespace and becomes
 * agentrun-tool, gets root through sudo. install.sh purges sudo and every sudoers file, and its last step checks they
 * are gone; that stays as it is for every other image. In this build alone, in the same root shell and only once
 * install.sh has exited 0 (its check passed), this puts sudo back from apt, then narrows it to one command:
 * - `user` leaves the groups sudo and admin, whose lines in the package's /etc/sudoers would give it every command with
 *   a password, and the build fails if any user is left in either;
 * - /usr, /usr/local and /usr/local/sbin are root's and written by no one else, or the build fails;
 * - the launcher, root:root 0755; then the grant file, root:root 0440, checked by visudo before it moves into place.
 * The box image's tool user, agentrun-tool (uid 2510), has no line and is in no group of a line, and init runs it with
 * no_new_privs.
 */
const ROOT_GRANT = [
	"apt-get update -qq",
	"DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends sudo >/dev/null",
	"rm -rf /var/lib/apt/lists/*",
	"for group in sudo admin; do if id -nG user | tr ' ' '\\n' | grep -qx $group; then gpasswd -d user $group >/dev/null; fi; done",
	`[ -z "$(getent group sudo admin | cut -d: -f4 | tr -d '\\n')" ]`,
	`[ -z "$(find /usr /usr/local ${DIAL_LAUNCHER.slice(0, DIAL_LAUNCHER.lastIndexOf("/"))} -maxdepth 0 \\( ! -user root -o ! -group root -o -perm /022 \\))" ]`,
	written(DIAL_LAUNCHER, DIAL_LAUNCHER_TEXT),
	`chmod 0755 ${DIAL_LAUNCHER}.new`,
	`mv -f ${DIAL_LAUNCHER}.new ${DIAL_LAUNCHER}`,
	written(GRANT_FILE, GRANT_TEXT),
	`chmod 0440 ${GRANT_FILE}.new`,
	`visudo -cqf ${GRANT_FILE}.new`,
	`mv -f ${GRANT_FILE}.new ${GRANT_FILE}`,
].join(" && ");
/** The build's root command: install.sh, which ends with its own check; the grant only once that passed; the build folder removed. */
const BUILD_INSTALL = ["sudo", "-n", "sh", "-c", `sh ${BUILD_DIR}/install.sh && ${ROOT_GRANT} && rm -rf ${BUILD_DIR}`];

/** A VM as Maritime answers one (S SandboxData), as far as this host reads it. */
interface Sandbox {
	id: string;
	name?: string | null;
	state: string;
	from?: string;
	resources?: { vcpu?: number; memoryMib?: number; diskGib?: number };
	dataPlaneUrl?: string;
	secret?: string | null;
	metadata?: Record<string, unknown>;
	createdAt?: string;
	endedReason?: string | null;
	pausedReason?: string | null;
}

/** A command as a data plane answers one (S Command). */
interface Command {
	id: string;
	state?: string;
	exitCode?: number | null;
	signal?: string | null;
	stdout?: string;
	stderr?: string;
}

/** agentrun-dial's command in a VM this process made: its data plane, the command's id, and the env it was started with. */
interface Dial {
	plane: Rest;
	command: string;
	env: Record<string, string>;
}

/** S SANDBOX_STATES: resuming is on its way back to running; pausing and paused are there and not running. */
const STATES: Readonly<Record<string, Machine["state"]>> = { starting: "starting", resuming: "starting", running: "running", pausing: "stopped", paused: "stopped" };

/** The error body (S sandboxErrorFromBody): { code, message, hint, ... }, Maritime's words; its status gives the code. */
const explain = ({ status, bytes, what }: { status: number; bytes: Uint8Array; what: string }) => {
	const body = jsonOf(bytes) as { code?: unknown; message?: unknown } | null;
	const words = [body?.code, body?.message].filter((part) => typeof part === "string" && part !== "").join(": ");
	return { message: `${what} answered ${status}${words ? `: ${words}` : ""}` };
};

/** An ended VM is none (Maritime keeps its record 7 days, S list); any other a machine, a state this host doesn't know stopped. */
function machineOf(sandbox: Sandbox): Machine | undefined {
	if (sandbox.state === "ended") return undefined;
	const state = STATES[sandbox.state];
	const created = dateOf(sandbox.createdAt);
	const { vcpu, memoryMib, diskGib } = sandbox.resources ?? {};
	const resources = { ...(isWhole(vcpu) ? { cpus: vcpu } : {}), ...(isWhole(memoryMib) ? { memoryMb: memoryMib } : {}), ...(isWhole(diskGib) ? { diskGb: diskGib } : {}) };
	const reason = sandbox.endedReason ?? sandbox.pausedReason;
	return {
		id: sandbox.id,
		labels: Object.fromEntries(Object.entries(sandbox.metadata ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
		...(typeof sandbox.from === "string" ? { image: sandbox.from } : {}),
		// One Maritime reads errored, or in a state this host doesn't know, is listed, so the janitor still ends it.
		state: state ?? "stopped",
		...(state === undefined ? { why: `Maritime reads it ${sandbox.state}${reason ? `: ${reason}` : ""}` } : {}),
		...(created ? { createdAt: created } : {}),
		...(Object.keys(resources).length > 0 ? { resources } : {}),
	};
}

/** Maritime's VMs as a dial MachineHost (./host.ts): no exec, no upload, no extend. */
class MaritimeHost implements MachineHost {
	readonly descriptor = MARITIME;
	readonly facts: HostFacts = {
		// agentrun-dial, a background command, starts init as its child; nothing is started through exec.
		daemon: "child",
		// D: "an isolated Linux micro-VM ... with its own kernel".
		isolation: "microvm",
		lifetime: "janitor",
		maxLifetimeMs: MAX_LIFETIME_MS,
		arch: "amd64",
		vendorAgentPorts: [],
		connect: MARITIME.connect,
	};
	readonly #api: Rest;
	readonly #fetch: typeof fetch;
	readonly #pollMs: number;
	/** Where a box build says what is no failure of it: a build VM whose delete failed. */
	readonly #onNote: ProviderNote | undefined;
	/** agentrun-dial's command in each VM this process made, by the VM's id. */
	readonly #dials = new Map<string, Dial>();

	constructor(options: { apiKey: string; apiUrl: string; fetch: typeof fetch; pollMs: number; onNote: ProviderNote | undefined }) {
		this.#fetch = options.fetch;
		this.#pollMs = options.pollMs;
		this.#onNote = options.onNote;
		this.#api = this.#client(options.apiUrl, { Authorization: `Bearer ${options.apiKey}` });
	}

	/** A REST client of one plane: the control plane with the key, or a VM's data plane with its secret. */
	#client(base: string, auth: Record<string, string>): Rest {
		return rest({ base, headers: () => ({ ...auth, Accept: "application/json" }), vendor: MARITIME.id, fetch: this.#fetch, timeoutMs: 30_000, retry: { attempts: 3, baseMs: 500 }, explain });
	}

	/** One call, bounded by ctx: its status and JSON answer, or a HostError in Maritime's words. */
	async #call(client: Rest, method: string, path: string, ctx: HostCall, init: RestInit = {}): Promise<{ status: number; body: unknown }> {
		const answer = orThrow(await client.call(method, client.url(path), { timeoutMs: ctx.timeoutMs, ...init }, ctx.signal));
		return { status: answer.status, body: jsonOf(answer.bytes) };
	}

	/**
	 * A size Maritime makes (1 to 16 vCPUs, whole GiB from 1 to 64, D limits) and an image that is a snapshot of the
	 * account by its name: the box snapshot prepareImage() answers, or one saved from a VM of it. Maritime refuses an OCI
	 * reference (L), and its stock templates hold no agentrun-dial.
	 */
	check(spec: Partial<ComputerSpec>): Refusal[] {
		const refusals: Refusal[] = [];
		const { image, cpus, memoryMb } = spec;
		if (image !== undefined && !(typeof image === "string" && SNAPSHOT_NAME.test(image) && !STOCK.has(image))) {
			refusals.push({ field: "image", message: `an image is a Maritime snapshot of the key's account that holds agentrun-dial, by its name: the box snapshot prepareImage() finds or builds (${boxMaritimeSnapshot()}), or one saved from a VM of it; Maritime refuses an OCI reference, and its stock templates (${[...STOCK].join(", ")}) have none` });
		}
		if (cpus !== undefined && !(isWhole(cpus) && cpus >= 1 && cpus <= MOST_CPUS)) refusals.push({ field: "cpus", message: `a Maritime VM has 1 to ${MOST_CPUS} vCPUs, a whole number` });
		if (memoryMb !== undefined && !(isWhole(memoryMb) && memoryMb >= 1024 && memoryMb <= MOST_MEMORY_MB && memoryMb % 1024 === 0)) {
			refusals.push({ field: "memoryMb", message: `a Maritime VM has 1 to ${MOST_MEMORY_MB / 1024} GiB of memory, in whole GiB` });
		}
		return refusals;
	}

	/**
	 * POST /v1/sandboxes: the request's name, the image (a snapshot's name) as `from`, the labels as metadata, a size when
	 * the request has one, egress to all (the VM fetches its daemon and dials), keepAwake, and the backstop as its time
	 * limit. 201 is a new VM; 200 is the live one of that name (O), which is exists. Only a 429 is sent again: a create
	 * with no answer may have made a VM, which the adapter finds by its name. Then, once the VM reads running within
	 * ctx.timeoutMs, agentrun-dial starts as a background command (#startDial). A VM that errors, a bound passed or a start
	 * that fails throws: a create that may have made a machine to the adapter, which ends it by its name; a refusal after
	 * the VM exists (a 401 or 402 at the data plane) the adapter reads as a create that made nothing (mayHaveMade), so it
	 * is ended here first.
	 */
	async create(req: MachineRequest, ctx: HostCall): Promise<{ id: string }> {
		const end = Date.now() + ctx.timeoutMs;
		if (req.boot === undefined) throw new HostError("invalid", "a Maritime VM dials the server, and the request has no boot env for it");
		const limit = Math.min(MOST_LIMIT_S, Math.max(LEAST_LIMIT_S, Math.ceil((Date.parse(req.backstopAt) - Date.now()) / 1000)));
		const json = {
			name: req.name,
			from: req.image,
			...(req.cpus === undefined ? {} : { vcpu: req.cpus }),
			...(req.memoryMb === undefined ? {} : { memoryMib: req.memoryMb }),
			metadata: req.labels,
			network: { egress: "all" },
			keepAwake: true,
			timeLimitSeconds: limit,
		};
		const made = await this.#call(this.#api, "POST", "/v1/sandboxes", ctx, { json, named: true, retry: (status) => status === 429 });
		const sandbox = made.body as Sandbox | null;
		if (typeof sandbox?.id !== "string" || !ID.test(sandbox.id)) throw new HostError("vendor", `POST /v1/sandboxes answered no VM id: ${show(sandbox?.id)}`);
		if (made.status !== 201) throw new HostError("exists", `Maritime holds a live VM named ${req.name} already (${sandbox.id})`);
		try {
			const running = await this.#untilRunning(sandbox, end, ctx, "agentrun-dial was not started");
			await this.#startDial(running, req.boot.env, { ...ctx, timeoutMs: Math.max(1, end - Date.now()) });
		} catch (error) {
			if (!(error instanceof HostError) || mayHaveMade(error.code)) throw error;
			throw await this.#unmade(sandbox.id, error);
		}
		return { id: sandbox.id };
	}

	/**
	 * Reads the VM until it runs, pollMs apart, by `end`: starting and resuming wait; any other state throws vendor.
	 * `then` says what a VM that never ran stops.
	 */
	async #untilRunning(posted: Sandbox, end: number, ctx: HostCall, then: string): Promise<Sandbox> {
		for (let found = posted; ; ) {
			if (found.state === "running") return found;
			if (found.state !== "starting" && found.state !== "resuming") {
				const reason = found.endedReason ?? found.pausedReason;
				throw new HostError("vendor", `Maritime reads the VM ${posted.id} ${found.state}${reason ? `: ${reason}` : ""}, so ${then}`);
			}
			if (Date.now() + this.#pollMs >= end) throw new HostError("timeout", `the VM ${posted.id} did not read running within ${seconds(ctx.timeoutMs)} (it reads ${found.state}), so ${then}`);
			await pause(this.#pollMs, ctx.signal);
			if (ctx.signal?.aborted) throw new HostError("aborted", `the wait for the VM ${posted.id} to run was aborted`);
			found = (await this.#call(this.#api, "GET", `/v1/sandboxes/${posted.id}`, { ...ctx, timeoutMs: Math.max(1, end - Date.now()) }, { retry: true })).body as Sandbox;
		}
	}

	/** The VM's data plane, a client with its secret; `then` says what a VM with none stops. */
	#planeOf(sandbox: Sandbox, then: string): Rest {
		if (typeof sandbox.dataPlaneUrl !== "string" || typeof sandbox.secret !== "string" || sandbox.secret === "") {
			throw new HostError("vendor", `Maritime answered no data plane for the VM ${sandbox.id}, so ${then}`);
		}
		try {
			return this.#client(httpsBase(sandbox.dataPlaneUrl, "the VM's data plane URL"), { "X-Maritime-Token": sandbox.secret });
		} catch (error) {
			throw new HostError("vendor", error instanceof Error ? error.message : String(error));
		}
	}

	/**
	 * POST {dataPlaneUrl}/commands: agentrun-dial's launcher (DIAL_LAUNCHER, the dialLaunch line) as root, `sudo -n` it
	 * with no argument, the one command the grant gives `user`, the boot env as the command's env, whose names the grant
	 * keeps, in the background (S RunParams: no timeout). Sent once: a start with no answer may have run.
	 */
	async #startDial(sandbox: Sandbox, env: Record<string, string>, ctx: HostCall): Promise<void> {
		const plane = this.#planeOf(sandbox, "agentrun-dial was not started");
		const command = await this.#run(plane, sandbox.id, env, ctx);
		this.#dials.set(sandbox.id, { plane, command, env });
	}

	/** The background command that runs agentrun-dial as root: its id. */
	async #run(plane: Rest, id: string, env: Record<string, string>, ctx: HostCall): Promise<string> {
		return this.#background(plane, id, { cmd: ["sudo", "-n", DIAL_LAUNCHER], env }, ctx);
	}

	/** A background command started on a VM's data plane, sent again only on a 429: its id. */
	async #background(plane: Rest, id: string, json: { cmd: string[]; env?: Record<string, string> }, ctx: HostCall): Promise<string> {
		const started = (await this.#call(plane, "POST", "/commands", ctx, { json: { ...json, background: true }, retry: (status) => status === 429 })).body as Command | null;
		if (typeof started?.id !== "string" || !ID.test(started.id)) throw new HostError("vendor", `the data plane of ${id} answered no command id: ${show(started?.id)}`);
		return started.id;
	}

	/** The VM a failed create made, ended by its id: the step's error in its own code, the end's outcome added. */
	async #unmade(id: string, error: HostError): Promise<HostError> {
		let outcome: string;
		try {
			await this.delete(id, { timeoutMs: 30_000 });
			outcome = `the VM ${id} it made was ended`;
		} catch (failed) {
			outcome = `the VM ${id} it made could not be ended (${failed instanceof Error ? failed.message : String(failed)}); Maritime ends it at its time limit`;
		}
		return new HostError(error.code, `${error.message}; ${outcome}`, error.status);
	}

	/**
	 * GET /v1/sandboxes/{id}; a 404 is none, and an ended VM is none. A VM read none drops what this process kept of its
	 * agentrun-dial, as delete() does: the adapter's release() skips delete() for a machine get() reads none.
	 */
	async get(id: string, ctx: HostCall): Promise<Machine | undefined> {
		const read = await this.#call(this.#api, "GET", `/v1/sandboxes/${encodeURIComponent(id)}`, ctx, { retry: true, accept: (status) => status === 404 || status === 410 || (status >= 200 && status < 300) });
		if (read.status === 404 || read.status === 410) {
			this.#dials.delete(id);
			return undefined;
		}
		const sandbox = read.body as Sandbox | null;
		if (typeof sandbox?.state !== "string") throw new HostError("vendor", `GET /v1/sandboxes/${id} answered no state`);
		const machine = machineOf({ ...sandbox, id: typeof sandbox.id === "string" ? sandbox.id : id });
		if (machine === undefined) this.#dials.delete(id);
		return machine;
	}

	/**
	 * GET /v1/sandboxes by the computers' name prefix, every page by cursor; ended VMs left out, and the asked labels
	 * matched here: whether Maritime's metadata filter matches exactly is unverified, and a listing that over-returns is
	 * safe where one that under-returns would let a sweep miss a machine.
	 */
	async list(labels: Record<string, string>, ctx: HostCall): Promise<Machine[]> {
		const asked = Object.entries(labels);
		return (await this.#named(NAME_PREFIX, () => ctx))
			.flatMap((sandbox) => machineOf(sandbox) ?? [])
			.filter((machine) => asked.every(([name, value]) => machine.labels[name] === value));
	}

	/** GET /v1/sandboxes by namePrefix, every page by cursor, each on call()'s bound: the VMs whose name starts so. */
	async #named(prefix: string, call: () => HostCall): Promise<Sandbox[]> {
		const page = async (cursor?: string) => {
			const query = new URLSearchParams({ namePrefix: prefix, limit: String(PAGE), ...(cursor ? { cursor } : {}) });
			const { body } = await this.#call(this.#api, "GET", `/v1/sandboxes?${query}`, call(), { retry: true });
			const read = body as { data?: unknown; nextCursor?: unknown } | null;
			if (!Array.isArray(read?.data)) throw new HostError("vendor", "GET /v1/sandboxes answered no list");
			const items = (read.data as Sandbox[]).filter((one) => typeof one?.id === "string" && typeof one.state === "string");
			return ok({ items, ...(typeof read.nextCursor === "string" && read.nextCursor !== "" ? { next: read.nextCursor } : {}) });
		};
		return orThrow(await allPages<Sandbox>(page, MAX_PAGES, { vendor: MARITIME.id, what: "GET /v1/sandboxes" })).filter((sandbox) => (sandbox.name ?? "").startsWith(prefix));
	}

	/** DELETE /v1/sandboxes/{id}: the VM ends (S: "Safe to repeat"); one Maritime no longer has is done. */
	async delete(id: string, ctx: HostCall): Promise<void> {
		this.#dials.delete(id);
		await this.#call(this.#api, "DELETE", `/v1/sandboxes/${encodeURIComponent(id)}`, ctx, { retry: true, accept: (status) => status === 404 || status === 410 || (status >= 200 && status < 300) });
	}

	/** agentrun-dial's command as its VM's data plane reads it now; undefined for a VM no command was started in here. */
	async #command(id: string, ctx: HostCall): Promise<Command | undefined> {
		const dial = this.#dials.get(id);
		if (dial === undefined) return undefined;
		const read = (await this.#call(dial.plane, "GET", `/commands/${dial.command}`, ctx, { retry: true })).body as Command | null;
		if (typeof read?.state !== "string") throw new HostError("vendor", `the data plane of ${id} answered no state for agentrun-dial's command`);
		return read;
	}

	/** What agentrun-dial wrote (the command's stdout, then its stderr: Maritime keeps the first MiB of each). */
	async dialLog(id: string, ctx: HostCall): Promise<string | undefined> {
		const command = await this.#command(id, ctx);
		return command === undefined ? undefined : `${command.stdout ?? ""}${command.stderr ?? ""}`;
	}

	/** agentrun-dial's exit code once its command exited; a kill is 128 and its signal's number. undefined while it runs. */
	async dialExit(id: string, ctx: HostCall): Promise<number | undefined> {
		const command = await this.#command(id, ctx);
		if (command === undefined || command.state === "running") return undefined;
		if (isWhole(command.exitCode)) return command.exitCode;
		return command.state === "killed" ? 128 + (SIGNALS[command.signal ?? ""] ?? SIGNALS.SIGKILL) : undefined;
	}

	/** agentrun-dial started once more: the same command with the same env, so the same machine dials. */
	async redial(id: string, ctx: HostCall): Promise<void> {
		const dial = this.#dials.get(id);
		if (dial === undefined) throw new HostError("not_found", `no agentrun-dial was started in the VM ${id} from this process, so it is not started again`);
		dial.command = await this.#run(dial.plane, id, dial.env, ctx);
	}

	/**
	 * GET /v1/snapshots, every page by cursor, each on call()'s bound (S SnapshotsResource.list: the account's snapshots
	 * and the stock templates): whether one has this name.
	 */
	async #saved(name: string, call: () => HostCall): Promise<boolean> {
		const page = async (cursor?: string) => {
			const query = new URLSearchParams({ limit: String(PAGE), ...(cursor ? { cursor } : {}) });
			const { body } = await this.#call(this.#api, "GET", `/v1/snapshots?${query}`, call(), { retry: true });
			const read = body as { data?: unknown; nextCursor?: unknown } | null;
			if (!Array.isArray(read?.data)) throw new HostError("vendor", "GET /v1/snapshots answered no list");
			return ok({ items: read.data as ({ name?: unknown } | null)[], ...(typeof read.nextCursor === "string" && read.nextCursor !== "" ? { next: read.nextCursor } : {}) });
		};
		return orThrow(await allPages(page, MAX_PAGES, { vendor: MARITIME.id, what: "GET /v1/snapshots" })).some((one) => one?.name === name);
	}

	/**
	 * The box image as a snapshot of the key's account, its name boxMaritimeSnapshot(): found in GET /v1/snapshots,
	 * or built once (`building` told first), as Morph's and Freestyle's box snapshots are. A build makes a VM of `base`
	 * (named BUILD_PREFIX, labelled BUILD_LABEL, awake, its time limit BUILD_TTL_S), writes the recipe's files as the data
	 * plane's user, runs install.sh as root through `sudo -n` and ROOT_GRANT once it passed, and saves the VM under the
	 * name (POST /v1/sandboxes/{id}/save: its disk and memory, S). A save that finds the name taken (409) is another
	 * build's of the same recipe, which every caller answers once the account lists it.
	 *
	 * One deadline, BUILD_MS, bounds all of it: a signal that cuts the call in flight, every listing page, command and
	 * save included, and the REST client's retries with it; the build then throws timeout (a cancel stays aborted). The
	 * VM's create alone is never signalled, only bounded (BUILD_CALL_MS a try): a cancel mid-call would lose the id of what
	 * Maritime made, so a cancel or the deadline is answered once the id is held. The build VM is then deleted on every
	 * path, on its own bound, CLEANUP_MS. A delete that fails is said: in a failed build's error, or as a note of a saved
	 * one, with the VM's id. Maritime ends that VM at its time limit, and every prepareImage first deletes the build VMs
	 * older than a build and its delete (#sweepBuilds), which the janitor never sees (list() is computers' alone). A create
	 * whose answer is lost leaves a VM that sweep finds too.
	 */
	async boxSnapshot(name: string, building: () => void, signal: AbortSignal | undefined): Promise<string> {
		const end = Date.now() + BUILD_MS;
		const deadline = new AbortController();
		const timer = setTimeout(() => deadline.abort(), BUILD_MS);
		const bound = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
		const call = (): HostCall => ({ timeoutMs: Math.max(1, Math.min(BUILD_CALL_MS, end - Date.now())), signal: bound });
		const made: { vm?: string } = {};
		let failed: { error: unknown } | undefined;
		try {
			await this.#sweepBuilds(name, call);
			if (await this.#saved(name, call)) return name;
			building();
			await this.#build(name, made, end, call, bound);
		} catch (error) {
			failed = { error: deadline.signal.aborted && !signal?.aborted ? new HostError("timeout", `the box build did not end within ${seconds(BUILD_MS)}`) : error };
		} finally {
			clearTimeout(timer);
		}
		const { vm } = made;
		const why = vm === undefined ? undefined : await this.#letGo(vm);
		if (vm !== undefined && why !== undefined) {
			const left = `its build VM ${vm} was not deleted (${why}): Maritime ends it at its ${seconds(BUILD_TTL_S * 1000)} time limit, and a later prepareImage deletes it`;
			if (failed === undefined) this.#onNote?.({ computer: vm, note: `the box snapshot ${name} was saved, and ${left}` });
			else failed = { error: new HostError(codeOfError({}, failed.error), `${failed.error instanceof Error ? failed.error.message : String(failed.error)}; ${left}`, statusOfError(failed.error)) };
		}
		if (failed !== undefined) throw failed.error;
		return name;
	}

	/** The build itself, on the deadline's signal: the VM made (its id kept in `made` at once), booted, built and saved. */
	async #build(name: string, made: { vm?: string }, end: number, call: () => HostCall, signal: AbortSignal): Promise<void> {
		if (signal.aborted) throw new HostError("aborted", "the box build was aborted before its VM was made");
		const json = { name: `${BUILD_PREFIX}${randomBytes(6).toString("hex")}`, from: BUILD_BASE, metadata: { [BUILD_LABEL]: name }, network: { egress: "all" }, keepAwake: true, timeLimitSeconds: BUILD_TTL_S };
		const posted = (await this.#call(this.#api, "POST", "/v1/sandboxes", { timeoutMs: BUILD_CALL_MS }, { json, retry: (status) => status === 429 })).body as Sandbox | null;
		if (typeof posted?.id !== "string" || !ID.test(posted.id)) throw new HostError("vendor", `POST /v1/sandboxes answered no VM id for the box build: ${show(posted?.id)}`);
		const vm = (made.vm = posted.id);
		if (signal.aborted) throw new HostError("aborted", `the box build was aborted after its VM ${vm} was made`);
		const unstarted = "box/install.sh was not started";
		const running = await this.#untilRunning(posted, end, { timeoutMs: Math.max(1, end - Date.now()), signal }, unstarted);
		const plane = this.#planeOf(running, unstarted);
		const files = await Promise.all(RECIPE_FILES.map(async (file) => `printf %s '${(await readFile(new URL(`../box/${file}`, import.meta.url))).toString("base64")}' | base64 -d > ${BUILD_DIR}/${file}`));
		await this.#ran(plane, vm, ["sh", "-c", ["umask 022", `rm -rf ${BUILD_DIR}`, `mkdir -p ${BUILD_DIR}`, ...files].join(" && ")], "the recipe's upload", end, call, signal);
		await this.#ran(plane, vm, BUILD_INSTALL, "box/install.sh", end, call, signal);
		const saved = await this.#call(this.#api, "POST", `/v1/sandboxes/${vm}/save`, { timeoutMs: Math.max(1, end - Date.now()), signal }, { json: { name }, retry: (status) => status === 429, accept: (status) => status === 409 || (status >= 200 && status < 300) });
		if (saved.status === 409 && !(await this.#saved(name, call))) throw new HostError("vendor", `POST /v1/sandboxes/${vm}/save answered 409, and the account lists no snapshot ${name}: ${show(saved.body)}`);
	}

	/** The build VM deleted on its own bound, CLEANUP_MS, whatever cut the build: undefined once done, else why not. */
	async #letGo(vm: string): Promise<string | undefined> {
		const cut = new AbortController();
		const timer = setTimeout(() => cut.abort(), CLEANUP_MS);
		try {
			await this.delete(vm, { timeoutMs: CLEANUP_MS, signal: cut.signal });
			return undefined;
		} catch (error) {
			return cut.signal.aborted ? `DELETE /v1/sandboxes/${vm} did not answer within ${seconds(CLEANUP_MS)}` : error instanceof Error ? error.message : String(error);
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * Build VMs a crash, a lost create answer or a failed delete left, deleted: named BUILD_PREFIX, labelled BUILD_LABEL,
	 * not ended, and made longer ago than a build and its delete take, so never a build still running (on any server). A
	 * listing or a delete that fails is a note, never the build's failure: Maritime ends each at its time limit either way.
	 * A cut by the deadline or a cancel is thrown.
	 */
	async #sweepBuilds(name: string, call: () => HostCall): Promise<void> {
		const said = (computer: string, what: string, then: string) => (error: unknown) => {
			if (call().signal?.aborted) throw error;
			this.#onNote?.({ computer, note: `${what} (${error instanceof Error ? error.message : String(error)}): ${then}` });
		};
		const before = Date.now() - BUILD_MS - CLEANUP_MS;
		const listed = await this.#named(BUILD_PREFIX, call).catch(said(name, "the box build VMs left before were not listed", "Maritime ends each at its time limit"));
		const left = (listed ?? []).filter((one) => one.state !== "ended" && typeof one.metadata?.[BUILD_LABEL] === "string" && (dateOf(one.createdAt)?.getTime() ?? Number.POSITIVE_INFINITY) < before);
		for (const one of left) await this.delete(one.id, call()).catch(said(one.id, `a box build's VM, made ${one.createdAt}, was not deleted`, "Maritime ends it at its time limit"));
	}

	/**
	 * A build command run to its end on the build VM: started in the background (a foreground command answers a stream,
	 * S), then read pollMs apart until it exits; one that exits other than 0, or is killed, throws in its last words.
	 */
	async #ran(plane: Rest, vm: string, cmd: string[], what: string, end: number, call: () => HostCall, signal: AbortSignal | undefined): Promise<void> {
		const command = await this.#background(plane, vm, { cmd }, call());
		for (;;) {
			const read = (await this.#call(plane, "GET", `/commands/${command}`, call(), { retry: true })).body as Command | null;
			if (typeof read?.state !== "string") throw new HostError("vendor", `the data plane of ${vm} answered no state for ${what}`);
			if (read.state !== "running") {
				if (read.state === "exited" && read.exitCode === 0) return;
				const ended = read.state === "killed" ? `was killed (${read.signal ?? "no signal named"})` : `exited ${show(read.exitCode)}`;
				throw new HostError("vendor", `${what} in the build VM ${vm} ${ended}: ${`${read.stderr ?? ""} ${read.stdout ?? ""}`.trim().slice(-BUILD_WORDS) || "no output"}`);
			}
			if (Date.now() + this.#pollMs >= end) throw new HostError("timeout", `${what} did not end within ${seconds(BUILD_MS)} in the build VM ${vm}`);
			await pause(this.#pollMs, signal);
			if (signal?.aborted) throw new HostError("aborted", `the box build was aborted while ${what} ran in ${vm}`);
		}
	}
}

/**
 * Computers that are Maritime VMs, on the shared adapter, each dialing the server that made it: a server with no public
 * https address (AGENTRUN_PUBLIC_URL) refuses a create in words before Maritime is called. Kind linux.
 */
export class MaritimeProvider extends HostedProvider {
	/**
	 * The provider contract's prepareImage (its descriptor declares it): the box image as a snapshot of the key's account,
	 * its name agentrun-box-<recipe hash>-<build hash> (boxMaritimeSnapshot), found or built (MaritimeHost.boxSnapshot),
	 * so a new recipe or launcher is a new snapshot.
	 * ok with the snapshot's name; onWait is told "build" once, before a build, never when the account has one.
	 */
	async prepareImage(context: CallContext & { onWait?: (making: "build" | "pull", tag: string) => void } = {}): Promise<Result<string>> {
		const name = boxMaritimeSnapshot();
		try {
			return ok(await (this.host as MaritimeHost).boxSnapshot(name, () => context.onWait?.("build", name), context.signal));
		} catch (error) {
			return withStatusOf(fail(codeOfError(this.host, error), `the box image ${name} as a Maritime snapshot: ${error instanceof Error ? error.message : String(error)}`), error);
		}
	}

	constructor(options: MaritimeProviderOptions) {
		const { apiKey, apiUrl = DEFAULT_API_URL, fetch: fetcher = globalThis.fetch, timeouts = {}, ...rest } = options ?? ({} as MaritimeProviderOptions);
		if (typeof apiKey !== "string" || apiKey === "") throw new Error("options.apiKey, a Maritime API key, is required: the provider reads no environment, so the caller passes it");
		if (typeof fetcher !== "function") throw new Error("options.fetch must be a function, as the global fetch is");
		super(new MaritimeHost({ apiKey, apiUrl: httpsBase(apiUrl, "the Maritime API URL"), fetch: fetcher, pollMs: timeoutsOf(timeouts).pollMs, onNote: rest.onNote }), { ...rest, timeouts });
	}
}
