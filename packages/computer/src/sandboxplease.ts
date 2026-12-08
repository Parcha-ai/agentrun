// The SandboxPlease host: sandboxes through SandboxPlease (https://sandboxplease.com), a router that starts each one on a
// provider it picks or the caller pins (E2B, Blaxel, Fly.io Sprites, Northflank, Tensorlake and others), over its REST
// API (https://api.sandboxplease.com/v1, a Bearer key). Its exec runs a command to its end, or streams the command's
// output as NDJSON, and takes no stdin: so the process starts detached under START_SCRIPT, with its stdin a fifo and its
// stdout and stderr files, all in a directory of its own; its output is read by streaming `tail -f` of those files from
// the byte read to, again after any stream that ends while the process runs; each write is one exec that writes the fifo;
// and kill is the shared pid kill, as root. A command runs as the sandbox's own user, root or one with passwordless sudo,
// which the adapter's scripts use. SandboxPlease keeps no labels, so they are a file in the sandbox (LABELS_PATH),
// root's, written at create and read back by get and list. The lifetime is the janitor's, by the deadline label, and
// SandboxPlease's own timer (timeout) is set to the request's backstop. The rest of the computer is the shared
// machine-host adapter's (./hosted/provider.ts).
import { randomBytes } from "node:crypto";
import { SANDBOXPLEASE, SANDBOXPLEASE_IMAGE } from "./descriptors/sandboxplease.js";
import { DEADLINE_LABEL } from "./drift.js";
import { type HostCall, HostError, type HostFacts, type Machine, type MachineHost, type MachineProcess, type MachineRequest } from "./host.js";
import { type FramedEvent, framedExec } from "./hosted/framed-exec.js";
import { orThrow, pause } from "./hosted/process.js";
import { HostedProvider, type HostedOptions } from "./hosted/provider.js";
import { httpsBase, jsonOf, ndjson, type Rest, rest } from "./hosted/rest.js";
import { PID_ECHO, PID_KILL, ROOT, shellCommand, shellLine } from "./hosted/scripts.js";
import { dateOf, isWhole } from "./hosted/values.js";
import type { ComputerResources, ComputerSpec, Refusal } from "./provider.js";
import type { ComputerErrorCode } from "./result.js";

/** The SandboxPlease provider's options: the key and SandboxPlease's routing, then the shared adapter's (HostedOptions). */
export interface SandboxPleaseProviderOptions extends Omit<HostedOptions, "kind" | "desktop"> {
	/** The SandboxPlease API key. The caller passes it; this provider never reads it from the environment. */
	apiKey: string;
	/** The REST API, ending in /v1; default https://api.sandboxplease.com/v1. */
	apiUrl?: string;
	/** Where each sandbox runs: "auto" (the default), a provider id ("e2b") or a provider and size ("e2b/standard"). */
	sandbox?: string;
	/**
	 * SandboxPlease's routing preferences, sent as they are with each create (sort, order, only, ignore, require,
	 * allow_fallbacks, region).
	 */
	provider?: Record<string, unknown>;
	/** The fetch every call goes through; default the global one. */
	fetch?: typeof fetch;
}

export async function create(options: SandboxPleaseProviderOptions): Promise<SandboxPleaseProvider> {
	return new SandboxPleaseProvider(options);
}

export const conformance = () => import("./conformance/sandboxplease.js");

export const DEFAULT_API_URL = "https://api.sandboxplease.com/v1";
/** The most a sandbox's timeout takes, in seconds (a day). */
const MAX_TIMEOUT_S = 86_400;
/** The longest any computer lives: SandboxPlease's day, less the adapter's backstop margin of 5 minutes and a minute of rounding. */
const MAX_LIFETIME_MS = (MAX_TIMEOUT_S - 6 * 60) * 1000;
/** Where the labels are kept in each sandbox: root's file, which the computer's user can read and not change. */
export const LABELS_PATH = "/etc/agentrun-labels.json";
/** The most the labels may be, names and values together; their JSON, one argument of one command, stays under the 128 KiB a Linux argument may hold. */
const LABELS_BYTES = 64 * 1024;
const LABELS_JSON_BYTES = 96 * 1024;
/** A label's name: printable ASCII without spaces, as the adapter's own. */
const LABEL_NAME = /^[\x21-\x7e]{1,128}$/;
/** A template, or a public image where the provider takes one: one word of printable ASCII. */
const IMAGE_REF = /^[\x21-\x7e]{1,512}$/;
/** SandboxPlease's error codes as the adapter's, where the status alone says another. */
const CODES: Readonly<Record<string, ComputerErrorCode>> = {
	...{ unauthorized: "denied", invalid_key: "denied", invite_required: "denied" },
	...{ upgrade_required: "limit", insufficient_credits: "limit", key_limit_reached: "limit", too_many_sandboxes: "limit", new_account_limit: "limit", rate_limited: "limit" },
	...{ not_found: "not_found", sandbox_ended: "gone", no_eligible_provider: "refused", provider_error: "vendor" },
};
/** SandboxPlease's statuses as the adapter's; killed is a record of a sandbox that will not come back, so none. */
const STATES: Readonly<Record<string, Machine["state"] | undefined>> = { running: "running", paused: "stopped", killed: undefined };

/**
 * Where each command's directory is made: in /tmp, under a name no one knows before the command starts. It is the
 * command user's alone (0700) and holds the command's stdin fifo (`in`), its stdout and stderr (`out`, `err`), the
 * record of its pid (`pid`) and, once it ended, its exit code (`exit`).
 */
const DIR_PREFIX = "/tmp/.agentrun-exec-";
/**
 * What runs detached in the command's directory ($1, then the argv), in a session of its own: it holds the fifo open to
 * read and write until it exits, so a write's open never waits and the argv never reads end of file between two writers;
 * records its pid and start time (as PID_WRAPPER's line, written whole and renamed); runs the argv with the fifo as its
 * stdin and its output appended to the two files; then records its exit code the same way.
 */
const RUN_SCRIPT = [
	"d=$1; shift",
	'command exec 3<>"$d/in" || exit 126',
	`${PID_ECHO} >"$d/pid.new" && mv -f "$d/pid.new" "$d/pid" || exit 126`,
	'"$@" <&3 3<&- >>"$d/out" 2>>"$d/err"',
	'echo $? >"$d/exit.new" && mv -f "$d/exit.new" "$d/exit"',
].join("\n");
/**
 * The one exec that starts a command ($1 RUN_SCRIPT, $2 its directory, then the argv). It makes the directory with mode
 * 0700, as mktemp -d does, and a path already there is never its own: the command does not start (exit 126). Then the
 * fifo and the two output files, RUN_SCRIPT detached from the exec (setsid, every stream its own), and it answers once
 * the pid record is there, so a write, a read and a kill all find it.
 */
const START_SCRIPT = [
	"r=$1; d=$2; shift 2",
	'mkdir -m 700 "$d" 2>/dev/null || { echo "agentrun: $d is already there, so it is not one this command made: the command did not start" >&2; exit 126; }',
	'mkfifo -m 600 "$d/in" && : >"$d/out" && : >"$d/err" || { rm -rf "$d"; exit 126; }',
	'setsid sh -c "$r" sh "$d" "$@" </dev/null >/dev/null 2>&1 &',
	"i=0",
	'while [ ! -s "$d/pid" ]; do i=$((i + 1)); [ "$i" -le 200 ] || { echo "agentrun: the command did not start within 10 s" >&2; exit 126; }; sleep 0.05; done',
].join("\n");
/**
 * The check a write, a read and a kill make of a command's directory ($d) before they use what is in it, from inside it
 * (cd, so the path can't be swapped after the check): the directory itself and not a link to another, owned by this
 * user with mode 0700. Else exit 4, in words.
 */
const OWN_DIR = `cd -P "$d" 2>/dev/null && [ "$(pwd -P)" = "$(cd -P "\${d%/*}" && pwd -P)/\${d##*/}" ] && [ "$(stat -c %u:%a .)" = "$(id -u):700" ] || { echo "$d is not the command's own directory" >&2; exit 4; }`;
/** Whether the recorded pid still runs with its start time: `alive` is 1 when it does. */
const ALIVE = 'alive=0; read -r pid start <pid 2>/dev/null && [ -r "/proc/$pid/stat" ] && s=$(cat "/proc/$pid/stat" 2>/dev/null) && set -- ${s##*") "} && [ "${20}" = "$start" ] && alive=1';
/**
 * The output read ($1 the directory, $2 and $3 the first byte of stdout and of stderr not read yet, counted from 1):
 * `tail -f` of each file from there, until the recorded pid is gone and each file is read to its end. First the bytes
 * read already go back to the disk, a hole punched where fallocate can, so the files hold at most one read's output on
 * disk and every offset stays as it was. Each stream starts with LEAD, which the host takes off: SandboxPlease drops a
 * U+FEFF that starts a stream, and one that starts the command's output is text like any other. With no directory the
 * command was killed (its directory removed): exit 3.
 */
const READ_SCRIPT = [
	'd=$1; [ -d "$d" ] || exit 3',
	OWN_DIR,
	"read -r pid start <pid || exit 3",
	'[ "$2" -gt 1 ] && fallocate -p -o 0 -l $(($2 - 1)) out 2>/dev/null',
	'[ "$3" -gt 1 ] && fallocate -p -o 0 -l $(($3 - 1)) err 2>/dev/null',
	'{ printf .; tail -c "+$2" -f --pid="$pid" out; } & t=$!',
	'{ printf . >&2; tail -c "+$3" -f --pid="$pid" err >&2; }',
	'wait "$t"',
].join("\n");
/** What READ_SCRIPT prints before each stream's bytes. */
const LEAD = ".";
/**
 * Where a command stands ($1 the directory): one line, `<alive> <stdout bytes> <stderr bytes> <exit code or ->`. With
 * no directory: exit 3.
 */
const STATE_SCRIPT = ['d=$1; [ -d "$d" ] || exit 3', OWN_DIR, ALIVE, 'c=-; [ -s exit ] && read -r c <exit', 'echo "$alive $(stat -c %s out) $(stat -c %s err) $c"'].join("\n");
/**
 * One write ($1 the directory, $2 the bytes as base64): into the fifo. With no fifo the command has ended (its
 * directory removed): exit 3. The fifo is checked to still be one before a byte is written, and the write opens it
 * where RUN_SCRIPT's sh holds it open, so the open never waits; the write itself waits while the command reads none.
 */
const WRITE_SCRIPT = ['d=$1; [ -p "$d/in" ] || exit 3', OWN_DIR, '[ -p in ] && [ ! -L in ] || exit 3', 'printf %s "$2" | base64 -d >in || exit 3'].join("\n");
/**
 * The kill ($1 the directory, $2 PID_KILL): the shared pid kill of the recorded pid and every process under it, as root,
 * since a command that became root through sudo is past its starter's signals. Then the directory is removed.
 */
const KILL_SCRIPT = ['d=$1; [ -d "$d" ] || exit 0', OWN_DIR, 'read -r pid start <pid 2>/dev/null || { cd / && rm -rf "$d"; exit 0; }', ROOT, '$p sh -c "$2" sh "$pid" "$start"', 'cd / && rm -rf "$d"'].join("\n");
/** The end of a command whose exit was read: its directory removed. */
const DONE_SCRIPT = ['d=$1; [ -d "$d" ] || exit 0', OWN_DIR, 'cd / && rm -rf "$d"'].join("\n");
/** The labels' write ($1 their JSON): root's file, written whole and renamed. */
const LABELS_SCRIPT = [ROOT, `printf '%s\\n' "$1" | $p sh -c 'umask 022 && cat >"$1.new" && mv -f "$1.new" "$1"' sh ${LABELS_PATH}`].join("\n");
/** One write's bytes: their base64 is one argument, under the 128 KiB a Linux argument may hold. */
const WRITE_BYTES = 64 * 1024;
/** A write, a kill or a state read is one short command: its own bound in the sandbox, and the call's past it. */
const STEP_S = 120;
const STEP_MS = 135_000;
/**
 * One output read's bound in the sandbox: past it, a read starts again from where it got to. Under the 300 s Node's
 * fetch waits between two pieces of a body, so a silent process's read ends on SandboxPlease's side first.
 */
const READ_S = 240;
/** How long the output read waits out reads that fail before it gives up: a router down this long is down. */
const READ_GIVE_UP_MS = 5 * 60_000;

/** A sandbox as the API answers it (Sandbox in the OpenAPI), as far as this host reads it. */
interface Sandbox {
	id: string;
	status: string;
	size?: { cpu?: unknown; memory_gb?: unknown };
	started_at?: string;
}

/** One line of a streamed exec, as far as this host reads it: output (ExecEvent); its exit is the command's state's. */
interface ExecEvent {
	type?: unknown;
	data?: unknown;
}

/** One command: its sandbox, its directory, and how many bytes of its stdout and stderr were read. */
interface Command {
	sandbox: string;
	dir: string;
	out: number;
	err: number;
	killed: AbortController;
}

/** The size SandboxPlease says a sandbox runs at, where it says one. */
function resourcesOf(sandbox: Sandbox): { resources?: ComputerResources } {
	const cpus = typeof sandbox.size?.cpu === "number" && sandbox.size.cpu > 0 ? sandbox.size.cpu : undefined;
	const memoryGb = typeof sandbox.size?.memory_gb === "number" && sandbox.size.memory_gb > 0 ? sandbox.size.memory_gb : undefined;
	const resources: ComputerResources = { ...(cpus === undefined ? {} : { cpus }), ...(memoryGb === undefined ? {} : { memoryMb: Math.round(memoryGb * 1024) }) };
	return Object.keys(resources).length > 0 ? { resources } : {};
}

/** Why these labels' names can't be kept, in words; undefined when they can. */
function namesProblem(labels: Record<string, unknown>): string | undefined {
	const names = Object.keys(labels).filter((name) => !LABEL_NAME.test(name));
	if (names.length > 0) return `SandboxPlease computers take label names of 1 to 128 printable ASCII characters with no space: ${names.map((name) => JSON.stringify(name)).join(", ")}`;
	return undefined;
}

/** Why these labels can't be kept, in words; undefined when they can. */
function labelProblem(labels: Record<string, unknown>): string | undefined {
	const named = namesProblem(labels);
	if (named) return named;
	const bytes = Buffer.byteLength(JSON.stringify(labels));
	if (bytes > LABELS_JSON_BYTES) return `SandboxPlease computers keep their labels in a file of at most ${LABELS_JSON_BYTES} bytes of JSON, and these come to ${bytes}`;
	return undefined;
}

class SandboxPleaseHost implements MachineHost {
	readonly descriptor = SANDBOXPLEASE;
	readonly facts: HostFacts = {
		daemon: "child",
		// The weakest the router may pick: a provider's sandbox may be a microVM, a gVisor sandbox or a container.
		isolation: "container",
		lifetime: "janitor",
		maxLifetimeMs: MAX_LIFETIME_MS,
		// The daemon uploaded is amd64's: a provider on arm64 refuses its install, in the adapter's words.
		arch: "amd64",
		// What listens on the base template on E2B before AgentRun runs anything: sshd, rpcbind and E2B's envd.
		vendorAgentPorts: [22, 111, 49983],
		labels: { bytes: LABELS_BYTES },
		// The base template on E2B leaves these writable by other users, as E2B's own template does (src/e2b.ts): create
		// makes them root's alone. A path the image lacks is skipped.
		rootOnly: ["/usr/local", "/usr/bin/envd", "/etc/inittab"],
	};
	readonly #apiKey: string;
	readonly #apiUrl: string;
	readonly #fetch: typeof fetch | undefined;
	readonly #sandbox: string;
	readonly #routing: Record<string, unknown> | undefined;
	readonly #api: Rest;
	/** The labels this host wrote or read, by sandbox: a paused sandbox's file can't be read until it runs again. */
	readonly #known = new Map<string, Record<string, string>>();

	constructor(options: { apiKey: string; apiUrl: string; sandbox: string; provider?: Record<string, unknown>; fetch?: typeof fetch }) {
		this.#apiKey = options.apiKey;
		this.#apiUrl = options.apiUrl;
		this.#fetch = options.fetch;
		this.#sandbox = options.sandbox;
		this.#routing = options.provider;
		this.#api = this.#client();
	}

	/** The API's client, with headers of one call's own beside the key (a create's Idempotency-Key). */
	#client(headers: Record<string, string> = {}): Rest {
		return rest({
			base: this.#apiUrl,
			headers: () => ({ Authorization: `Bearer ${this.#apiKey}`, Accept: "application/json", ...headers }),
			vendor: SANDBOXPLEASE.id,
			...(this.#fetch ? { fetch: this.#fetch } : {}),
			timeoutMs: 30_000,
			retry: { attempts: 3, baseMs: 500 },
			// Every refusal's body is { error: { code, message, hint } }: the code is read as the adapter's, the message and hint are the words.
			explain: ({ status, bytes, what }) => {
				const error = (jsonOf(bytes) as { error?: { code?: unknown; message?: unknown; hint?: unknown } } | null)?.error;
				const code = typeof error?.code === "string" ? CODES[error.code] : undefined;
				const words = [error?.message, error?.hint].filter((one): one is string => typeof one === "string" && one !== "").join(" ");
				return { ...(code ? { code } : {}), message: `${what} answered ${status}${typeof error?.code === "string" ? ` ${error.code}` : ""}${words ? `: ${words}` : ""}` };
			},
		});
	}

	async #call<T>(method: string, path: string, json: unknown, ctx: HostCall, extra: { retry?: boolean; bytes?: Uint8Array<ArrayBuffer> } = {}, api: Rest = this.#api): Promise<T> {
		const answer = orThrow(await api.call(method, api.url(path), { ...(json === undefined ? {} : { json }), timeoutMs: ctx.timeoutMs, ...extra }, ctx.signal));
		return jsonOf(answer.bytes) as T;
	}

	/** One command run to its end in the sandbox (POST .../exec), never sent twice: its exit code and output. */
	async #run(id: string, cmd: string, timeoutS: number, ctx: HostCall): Promise<{ exitCode: number; stdout: string; stderr: string }> {
		const ran = await this.#call<{ exit_code?: unknown; stdout?: unknown; stderr?: unknown }>("POST", `/sandboxes/${encodeURIComponent(id)}/exec`, { cmd, timeout: Math.max(1, timeoutS) }, ctx);
		if (typeof ran?.exit_code !== "number") throw new Error(`POST /sandboxes/${id}/exec: no exit code in the answer`);
		return { exitCode: ran.exit_code, stdout: typeof ran.stdout === "string" ? ran.stdout : "", stderr: typeof ran.stderr === "string" ? ran.stderr : "" };
	}

	/** A script with its arguments, run to its end within STEP_S: its exit code and output. */
	#step(id: string, script: string, args: readonly string[], signal?: AbortSignal): Promise<{ exitCode: number; stdout: string; stderr: string }> {
		return this.#run(id, shellCommand(script, args), STEP_S, { timeoutMs: STEP_MS, ...(signal ? { signal } : {}) });
	}

	/** The labels kept in the sandbox; none where the file is not there (a sandbox this host did not make, or one whose create stopped before it). */
	async #labels(id: string, ctx: HostCall): Promise<Record<string, string>> {
		const read = await this.#api.call("GET", this.#api.url(`/sandboxes/${encodeURIComponent(id)}/files?path=${encodeURIComponent(LABELS_PATH)}`), { timeoutMs: ctx.timeoutMs, retry: true }, ctx.signal);
		if (!read.ok && read.error.code === "not_found") return {};
		const labels = jsonOf(orThrow(read).bytes);
		if (labels === null || typeof labels !== "object" || Array.isArray(labels)) return {};
		const kept = Object.fromEntries(Object.entries(labels).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
		this.#known.set(id, { ...kept });
		return kept;
	}

	async #writeLabels(id: string, labels: Record<string, string>, ctx: HostCall): Promise<void> {
		const wrote = await this.#run(id, shellCommand(LABELS_SCRIPT, [JSON.stringify(labels)]), STEP_S, ctx);
		if (wrote.exitCode !== 0) throw new Error(`writing the labels to ${LABELS_PATH} failed (exit ${wrote.exitCode}): ${wrote.stderr.trim().slice(0, 300)}`);
		this.#known.set(id, { ...labels });
	}

	async #machineOf(sandbox: Sandbox, ctx: HostCall): Promise<Machine | undefined> {
		const created = dateOf(sandbox.started_at);
		const known = sandbox.status in STATES;
		const state = known ? STATES[sandbox.status] : "stopped";
		if (state === undefined) {
			this.#known.delete(sandbox.id);
			return undefined;
		}
		// A paused one's labels are those this host last wrote or read; one it never did has none it can read.
		let labels: Record<string, string> = { ...(this.#known.get(sandbox.id) ?? {}) };
		try {
			if (state === "running") labels = await this.#labels(sandbox.id, ctx);
		} catch (error) {
			// It ended between its read and its labels' (409 sandbox_ended): a killed sandbox, which is none.
			if (error instanceof HostError && error.code === "gone") {
				this.#known.delete(sandbox.id);
				return undefined;
			}
			throw error;
		}
		return {
			id: sandbox.id,
			labels,
			state,
			...(known ? {} : { why: `SandboxPlease reads its status as ${sandbox.status}` }),
			...(created ? { createdAt: created } : {}),
			...resourcesOf(sandbox),
		};
	}

	/**
	 * A spec's image is a SandboxPlease template, or a public image where the provider picked takes one; its size is whole
	 * CPUs and whole GiB of memory; a label's name is one word. Their size is the adapter's to check (facts.labels).
	 */
	check(spec: Partial<ComputerSpec>): Refusal[] {
		const refusals: Refusal[] = [];
		const { image, cpus, memoryMb, labels } = spec;
		if (image !== undefined && !(typeof image === "string" && IMAGE_REF.test(image))) refusals.push({ field: "image", message: `an image is a SandboxPlease template, such as ${SANDBOXPLEASE_IMAGE}, or a public image reference where the provider takes one` });
		if (cpus !== undefined && !(isWhole(cpus) && cpus >= 1)) refusals.push({ field: "cpus", message: "a SandboxPlease computer has a whole number of CPUs" });
		if (memoryMb !== undefined && !(isWhole(memoryMb) && memoryMb >= 1024 && memoryMb % 1024 === 0)) refusals.push({ field: "memoryMb", message: "a SandboxPlease computer's memory is a whole number of GiB, such as 4096" });
		const problem = labels !== null && typeof labels === "object" && !Array.isArray(labels) ? namesProblem(labels) : undefined;
		if (problem) refusals.push({ field: "labels", message: problem });
		return refusals;
	}

	/**
	 * POST /v1/sandboxes with the spec's template, its size when it names one, the routing, and timeout to the request's
	 * backstop, under an Idempotency-Key of this one request, so sent again on no answer it starts one sandbox. Then the
	 * labels go into the sandbox; a sandbox they could not be written to is deleted, since no listing would find it.
	 */
	async create(req: MachineRequest, ctx: HostCall): Promise<{ id: string; machine?: Machine }> {
		const problem = labelProblem(req.labels);
		if (problem) throw new HostError("limit", `${problem}; give a shorter network list or labels`);
		const seconds = Math.ceil((Date.parse(req.backstopAt) - Date.now()) / 1000);
		const body = {
			sandbox: this.#sandbox,
			template: req.image,
			...(req.cpus === undefined && req.memoryMb === undefined ? {} : { size: { ...(req.cpus === undefined ? {} : { cpu: req.cpus }), ...(req.memoryMb === undefined ? {} : { memory_gb: req.memoryMb / 1024 }) } }),
			timeout: Math.min(MAX_TIMEOUT_S, Math.max(60, seconds)),
			...(this.#routing ? { provider: this.#routing } : {}),
		};
		const made = await this.#call<Sandbox>("POST", "/sandboxes", body, ctx, { retry: true }, this.#client({ "Idempotency-Key": `agentrun-${req.name}-${req.backstopAt}` }));
		if (typeof made?.id !== "string") throw new Error("POST /sandboxes: no sandbox id in the answer");
		try {
			await this.#writeLabels(made.id, req.labels, ctx);
		} catch (error) {
			await this.delete(made.id, { timeoutMs: 30_000 }).catch(() => {});
			throw error;
		}
		const created = dateOf(made.started_at);
		return { id: made.id, machine: { id: made.id, labels: { ...req.labels }, state: "running", ...(created ? { createdAt: created } : {}), ...resourcesOf(made) } };
	}

	/** GET /v1/sandboxes/{id} and, while it runs, its labels (a paused one's as this host last knew them); a killed sandbox's record is none. */
	async get(id: string, ctx: HostCall): Promise<Machine | undefined> {
		return this.#machineOf(await this.#call<Sandbox>("GET", `/sandboxes/${encodeURIComponent(id)}`, undefined, ctx, { retry: true }), ctx);
	}

	/**
	 * Every running sandbox of the key that carries these labels: SandboxPlease's listing has no filter, so each running
	 * sandbox's labels are read, within ctx.timeoutMs in all. One whose read fails at its provider is left out of this
	 * listing alone. A paused one is listed by the labels this host last wrote or read, as no file read reaches it.
	 */
	async list(labels: Record<string, string>, ctx: HostCall): Promise<Machine[]> {
		const until = Date.now() + ctx.timeoutMs;
		const listed = await this.#call<{ data?: Sandbox[] }>("GET", "/sandboxes", undefined, ctx, { retry: true });
		const running = (Array.isArray(listed?.data) ? listed.data : []).filter((one) => typeof one?.id === "string" && (one.status === "running" || (one.status === "paused" && this.#known.has(one.id))));
		const machines: Machine[] = [];
		for (const sandbox of running) {
			const left = until - Date.now();
			if (left <= 0) throw new HostError("timeout", `reading the labels of ${running.length} sandboxes took past ${ctx.timeoutMs} ms`);
			let machine: Machine | undefined;
			try {
				machine = await this.#machineOf(sandbox, { timeoutMs: left, ...(ctx.signal ? { signal: ctx.signal } : {}) });
			} catch (error) {
				// One that ended between the listing and the read is not listed, nor one whose provider fails the read (another
				// user's sandbox can answer 502 for a file it lacks): the next listing reads it again.
				if (error instanceof HostError && (error.code === "not_found" || error.code === "vendor")) continue;
				throw error;
			}
			if (machine && Object.entries(labels).every(([name, value]) => machine.labels[name] === value)) machines.push(machine);
		}
		return machines;
	}

	/** DELETE /v1/sandboxes/{id}; one already ended is fine. */
	async delete(id: string, ctx: HostCall): Promise<void> {
		const done = await this.#api.call("DELETE", this.#api.url(`/sandboxes/${encodeURIComponent(id)}`), { timeoutMs: ctx.timeoutMs, retry: true }, ctx.signal);
		if (!done.ok && done.error.code !== "not_found" && done.error.code !== "gone") orThrow(done);
		this.#known.delete(id);
	}

	/** argv to its end in one call, as the sandbox's command user, with no input. */
	run(id: string, argv: readonly string[], ctx: HostCall): Promise<{ exitCode: number; stdout: string; stderr: string }> {
		return this.#run(id, shellLine(argv), Math.ceil(ctx.timeoutMs / 1000), { ...ctx, timeoutMs: ctx.timeoutMs + 15_000 });
	}

	/**
	 * argv detached under START_SCRIPT, through framedExec: its output read by READ_SCRIPT's streamed exec, from the byte
	 * read to, until the process is gone and every byte is read; a write is one exec per WRITE_BYTES into its fifo, and
	 * there is no end of stdin (a fifo held open has none), which nothing the adapter runs waits for. kill is
	 * KILL_SCRIPT's. A write or a kill whose directory is not the command's own is refused.
	 */
	exec(id: string, argv: readonly string[], ctx: HostCall): Promise<MachineProcess> {
		return framedExec<Command>(
			{
				start: (argv, ctx) => this.#start(id, argv, ctx),
				events: (command) => this.#events(command),
				write: async (command, text) => {
					const bytes = Buffer.from(text, "utf8");
					for (let at = 0; at < bytes.length; at += WRITE_BYTES) {
						const { exitCode } = await this.#step(command.sandbox, WRITE_SCRIPT, [command.dir, bytes.subarray(at, at + WRITE_BYTES).toString("base64")]);
						if (exitCode === 3) throw new Error("the process has ended");
						// Its words never hold what was written: it may be a disk's token.
						if (exitCode === 4) throw new Error(`the command's stdin at ${command.dir} is not the command's own: the write was refused`);
						if (exitCode !== 0) throw new Error(`writing to the command failed (exit ${exitCode})`);
					}
				},
				kill: async (command) => {
					command.killed.abort();
					const { exitCode } = await this.#step(command.sandbox, KILL_SCRIPT, [command.dir, PID_KILL]);
					if (exitCode === 4) throw new Error(`the command's pid record at ${command.dir} is not the command's own: the kill was refused`);
				},
			},
			argv,
			ctx,
		);
	}

	async #start(id: string, argv: readonly string[], ctx: HostCall): Promise<Command> {
		const dir = `${DIR_PREFIX}${randomBytes(8).toString("hex")}`;
		const started = await this.#run(id, shellCommand(START_SCRIPT, [RUN_SCRIPT, dir, ...argv]), Math.max(30, Math.ceil(ctx.timeoutMs / 1000)), ctx);
		if (started.exitCode !== 0) throw new Error(`the command did not start (exit ${started.exitCode}): ${started.stderr.trim().slice(0, 300)}`);
		return { sandbox: id, dir, out: 0, err: 0, killed: new AbortController() };
	}

	/**
	 * The command's output from its start, then its exit code. Each read streams the two files from the bytes read so
	 * far; when one ends, the command's state says whether to read on (it runs, or bytes are left), or it ended: its exit
	 * code is read and its directory removed. Ends with no exit code once it was killed; throws once no read gave output
	 * or the command's state for READ_GIVE_UP_MS: a stream that opens and then fails is no answer.
	 */
	async *#events(command: Command): AsyncGenerator<FramedEvent> {
		const { killed } = command;
		let answeredAt = Date.now();
		for (;;) {
			try {
				const body = { cmd: shellCommand(READ_SCRIPT, [command.dir, String(command.out + 1), String(command.err + 1)]), stream: true, timeout: READ_S };
				const opened = orThrow(await this.#api.stream("POST", this.#api.url(`/sandboxes/${encodeURIComponent(command.sandbox)}/exec`), { json: body, timeoutMs: STEP_MS }, killed.signal));
				const led = { stdout: false, stderr: false };
				for await (const line of ndjson(opened.body)) {
					const event = line as ExecEvent;
					if ((event.type === "stdout" || event.type === "stderr") && typeof event.data === "string" && event.data !== "") {
						const text = led[event.type] ? event.data : event.data.slice(LEAD.length);
						led[event.type] = true;
						if (text === "") continue;
						answeredAt = Date.now();
						const bytes = Buffer.byteLength(text, "utf8");
						if (event.type === "stdout") command.out += bytes;
						else command.err += bytes;
						yield { stream: event.type, text };
					}
				}
				const state = await this.#step(command.sandbox, STATE_SCRIPT, [command.dir], killed.signal);
				if (state.exitCode === 3) return;
				if (state.exitCode !== 0) throw new Error(`reading the command's state failed (exit ${state.exitCode}): ${state.stderr.trim().slice(0, 300)}`);
				answeredAt = Date.now();
				const [alive, out, err, code] = state.stdout.trim().split(" ");
				if (alive === "1" || Number(out) > command.out || Number(err) > command.err) continue;
				await this.#step(command.sandbox, DONE_SCRIPT, [command.dir]).catch(() => {});
				if (code !== undefined && /^\d+$/.test(code)) yield { exit: Number(code) };
				return;
			} catch (error) {
				if (killed.signal.aborted) return;
				const code = error instanceof HostError ? error.code : "vendor";
				if (code === "not_found" || code === "gone") return;
				if (code !== "timeout" && code !== "vendor" && code !== "limit") throw error;
				if (Date.now() - answeredAt >= READ_GIVE_UP_MS) {
					throw new Error(`SandboxPlease answered no read of the output of ${command.dir} for ${READ_GIVE_UP_MS / 60_000} minutes, so it is read no more: the last answer was ${(error as Error).message}`);
				}
				await pause(1_000, killed.signal);
			}
		}
	}

	/** The daemon's upload through the files API (PUT .../files?path=), as the sandbox's command user. */
	async upload(id: string, path: string, bytes: Uint8Array, ctx: HostCall): Promise<void> {
		await this.#call("PUT", `/sandboxes/${encodeURIComponent(id)}/files?path=${encodeURIComponent(path)}`, undefined, ctx, { retry: true, bytes: new Uint8Array(bytes) });
	}

	/** The janitor's deadline label, moved: the labels file written again with it. */
	async extend(id: string, endsAt: Date, ctx: HostCall): Promise<void> {
		const labels = await this.#labels(id, ctx);
		await this.#writeLabels(id, { ...labels, [DEADLINE_LABEL]: endsAt.toISOString() }, ctx);
	}
}

export class SandboxPleaseProvider extends HostedProvider {
	constructor(options: SandboxPleaseProviderOptions) {
		const { apiKey, apiUrl = DEFAULT_API_URL, sandbox = "auto", provider, fetch, maxLifetimeMs = MAX_LIFETIME_MS, ...rest } = options ?? ({} as SandboxPleaseProviderOptions);
		if (typeof apiKey !== "string" || apiKey === "") throw new Error("options.apiKey, the SandboxPlease API key, is required: the provider reads no environment, so the caller passes it");
		if (typeof sandbox !== "string" || sandbox === "") throw new Error('options.sandbox is "auto", a provider id such as "e2b", or a provider and size such as "e2b/standard"');
		if (provider !== undefined && (provider === null || typeof provider !== "object" || Array.isArray(provider))) throw new Error("options.provider is an object of SandboxPlease's routing preferences, such as { sort: \"price\" }");
		const host = new SandboxPleaseHost({ apiKey, apiUrl: httpsBase(apiUrl, "the SandboxPlease API URL"), sandbox, ...(provider ? { provider } : {}), ...(fetch ? { fetch } : {}) });
		super(host, { ...rest, maxLifetimeMs });
	}
}
