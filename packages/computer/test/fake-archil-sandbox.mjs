// A fake of the slice of Archil's `disk` SDK the archil provider calls (src/archil.ts): `new Archil({ apiKey, region })`
// and its `sandboxes` (create, get, list), each Sandbox's run, refresh, stop, start, pause, resume and delete, and each
// process's output, sendInput, closeStdin, kill and wait. It plays the vendor's sandboxes over the adapter's one fake
// host (fake-host.mjs): a sandbox is a fake machine, whose root shell runs the adapter's scripts and whose computerd
// answers the bridge, so the provider's create, files and delete go through computerd as they would in Archil. Any other
// command (a test's own `sh -c ...`, `cat`) runs as a real process on this machine, so exit codes, stderr, binary
// stdin and kill are real. Nothing reaches the network, and no SDK is loaded.
//
// What it holds to, as the SDK's docs say (FACTS: the vendor facts, from disk 1.15.1): a process runs only in a running
// sandbox; pause keeps every process and closes the attached connections; stop ends every process and keeps the files;
// start boots a stopped one with its mounts unless given others; a missing sandbox is ArchilApiError 404.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fakeHost } from "./fake-host.mjs";
import { rootVerb } from "./fake-archil.mjs";
import { scriptOfWords } from "./fake-shell.mjs";

export const REGION = "aws-us-east-1";
export const DISK = "dsk-00000000000baf76";
export const KEY = "fake-test-key";

/** The SDK's error for an API answer that is not ok: its HTTP status and Archil's code. */
export class ArchilApiError extends Error {
	name = "ArchilApiError";
	constructor(status, code, message) {
		super(message);
		this.status = status;
		this.code = code;
	}
}

/**
 * The argv a command the provider gives run() carries in its env: AGENTRUN_ARGV_0..n, read back as a shell would run the
 * one command this fake takes, `set -- "$AGENTRUN_ARGV_0" ...; unset AGENTRUN_ARGV_0 ...; exec "$@"`. Any other command
 * throws, so a provider that quotes argv into the command itself never runs here.
 */
export function argvOf(command, env = {}) {
	const names = Object.keys(env)
		.filter((name) => /^AGENTRUN_ARGV_\d+$/.test(name))
		.sort((a, b) => Number(a.slice(13)) - Number(b.slice(13)));
	names.forEach((name, i) => {
		if (name !== `AGENTRUN_ARGV_${i}`) throw new Error(`run's env skips AGENTRUN_ARGV_${i}`);
	});
	const want = `set -- ${names.map((name) => `"$${name}"`).join(" ")}; unset ${names.join(" ")}; exec "$@"`;
	if (names.length === 0 || command !== want) throw new Error(`the fake runs only the provider's argv-by-env command, not ${JSON.stringify(command)}`);
	return names.map((name) => env[name]);
}

/** Whether argv is one of the adapter's own commands, which the fake host's root shell runs. */
const adapterCommand = (argv) => scriptOfWords(argv) !== undefined || rootVerb(argv) !== undefined || argv[2]?.includes("base64 -d") || argv[2]?.includes("touch");

/** Two tagged streams merged into one, in the order their chunks come, as SandboxProcess.output gives them. */
function merged(stdout, stderr) {
	const queue = [];
	let open = 2;
	let wake;
	const pump = async (stream, name) => {
		try {
			for await (const data of stream) {
				queue.push({ stream: name, offset: 0, data: new Uint8Array(data) });
				wake?.();
			}
		} catch {
			// A stream that broke ends like one that ended.
		}
		open--;
		wake?.();
	};
	void pump(stdout, "stdout");
	void pump(stderr, "stderr");
	return {
		async *[Symbol.asyncIterator]() {
			for (;;) {
				if (queue.length > 0) yield queue.shift();
				else if (open === 0) return;
				else await new Promise((done) => (wake = done));
			}
		},
	};
}

/**
 * The fake SDK. Options: region, the one the account's key is for (a client made for another is refused at its first
 * call, as Archil's per-region keys are); host, the fake host's options (fake-host.mjs); others, sandboxes of the
 * account this provider never made ({ name, labels, status }), which the listing shows.
 * The answer: Archil (the client class), calls (every client made and every call, in order: ["new", options],
 * ["create", request, options], ["get", id], ["list", options], ["run", id, command, options], ["stop", id],
 * ["start", id, options], ["pause", id], ["resume", id], ["delete", id]), records (each sandbox by id), fake (the fake
 * host), spawned (the real processes it started), and machineOf(id).
 */
export function fakeArchil({ region = REGION, host: hostOptions = {}, others = [] } = {}) {
	const fake = fakeHost(hostOptions);
	const calls = [];
	const records = new Map();
	const spawned = new Set();
	const now = () => new Date();
	const missing = (id) => new ArchilApiError(404, "sandbox_not_found", `Sandbox ${id} not found`);
	const record = (id) => {
		const found = records.get(id);
		if (found === undefined || found.status === "deleted") throw missing(id);
		return found;
	};
	const machineOf = (id) => fake.machines.get(records.get(id)?.machine);
	const closeConnections = (m) => {
		for (const bridge of m?.bridges ?? []) bridge.exit(255);
		if (m) m.bridges = [];
	};
	const endProcesses = (rec) => {
		const m = fake.machines.get(rec.machine);
		closeConnections(m);
		if (m) {
			m.init = undefined;
			m.processes = [];
		}
		for (const child of rec.children) child.kill("SIGKILL");
		rec.children.clear();
	};

	for (const other of others) {
		const id = randomUUID();
		records.set(id, { id, name: other.name, labels: { ...(other.labels ?? {}) }, status: other.status ?? "running", vcpuCount: 1, memSizeMiB: 2048, mounts: [], createdAt: now(), children: new Set(), machine: undefined, network: undefined });
	}

	/** One process: the fake host's (an adapter command) or a real one (anything else), as a SandboxProcess. */
	async function processOf(rec, argv) {
		const id = randomUUID();
		if (adapterCommand(argv)) {
			const proc = await fake.host.exec(rec.machine, argv, { timeoutMs: 2_000 });
			return {
				id,
				output: merged(proc.stdout, proc.stderr),
				sendInput: (data) => proc.write(typeof data === "string" ? Buffer.from(data) : data),
				closeStdin: () => proc.end(),
				kill: () => proc.kill(),
				disconnect: async () => {},
				wait: async () => {
					const code = await proc.wait();
					return { status: code === 0 ? "completed" : "failed", exitCode: code, stdout: "", stderr: "" };
				},
			};
		}
		if (argv[0] === "cat" && argv.length === 2 && argv[1].startsWith("/")) {
			// One file of the sandbox's own, read from its machine, never this host's.
			const bytes = fake.machines.get(rec.machine)?.files.get(argv[1]);
			const { PassThrough } = await import("node:stream");
			const [out, err] = [new PassThrough(), new PassThrough()];
			if (bytes === undefined) err.end(`cat: ${argv[1]}: No such file or directory\n`);
			else err.end();
			out.end(bytes ?? Buffer.alloc(0));
			const code = bytes === undefined ? 1 : 0;
			return {
				id,
				output: merged(out, err),
				sendInput: async () => {},
				closeStdin: async () => {},
				kill: async () => {},
				disconnect: async () => {},
				wait: async () => ({ status: code === 0 ? "completed" : "failed", exitCode: code, stdout: "", stderr: "" }),
			};
		}
		const child = spawn(argv[0], argv.slice(1), { stdio: ["pipe", "pipe", "pipe"] });
		spawned.add(child);
		rec.children.add(child);
		let killed = false;
		const ended = new Promise((done) => child.on("close", (code, signal) => done({ code, signal })));
		child.stdin.on("error", () => {});
		return {
			id,
			pid: child.pid,
			output: merged(child.stdout, child.stderr),
			sendInput: (data) => new Promise((done, fail) => child.stdin.write(typeof data === "string" ? Buffer.from(data) : Buffer.from(data), (error) => (error ? fail(error) : done()))),
			closeStdin: async () => void child.stdin.end(),
			kill: async () => {
				killed = true;
				calls.push(["kill", rec.id, id]);
				child.kill("SIGKILL");
			},
			disconnect: async () => {},
			wait: async () => {
				const { code } = await ended;
				rec.children.delete(child);
				return killed || code === null ? { status: "cancelled", stdout: "", stderr: "" } : { status: code === 0 ? "completed" : "failed", exitCode: code, stdout: "", stderr: "" };
			},
		};
	}

	/** A Sandbox as the SDK gives one: its fields as last read, its calls reading the record live. */
	function sandboxOf(rec) {
		const sandbox = {
			id: rec.id,
			name: rec.name,
			labels: { ...rec.labels },
			status: rec.status,
			vcpuCount: rec.vcpuCount,
			memSizeMiB: rec.memSizeMiB,
			mounts: rec.mounts.map((mount) => ({ ...mount })),
			createdAt: rec.createdAt,
			...(rec.exitReason === undefined ? {} : { exitReason: rec.exitReason }),
			async refresh() {
				calls.push(["refresh", rec.id]);
				Object.assign(sandbox, sandboxOf(record(rec.id)));
				return sandbox;
			},
			async run(command, options = {}) {
				calls.push(["run", rec.id, command, structuredClone({ ...options })]);
				const now = record(rec.id);
				if (now.status !== "running") throw new ArchilApiError(409, "sandbox_not_running", `Sandbox ${rec.id} is ${now.status}, not running`);
				if (options.terminal) throw new Error("the fake runs no PTY: the provider asks for none");
				return processOf(now, argvOf(command, options.env));
			},
			async stop() {
				calls.push(["stop", rec.id]);
				const now = record(rec.id);
				if (now.status === "pausing") throw new ArchilApiError(409, "sandbox_pausing", "a pause is in progress");
				endProcesses(now);
				now.status = "stopped";
				return sandboxOf(now);
			},
			async start(options = {}) {
				calls.push(["start", rec.id, structuredClone({ ...options })]);
				const now = record(rec.id);
				if (!["stopped", "paused", "failed", "exited"].includes(now.status)) throw new ArchilApiError(409, "sandbox_start_conflict", `Sandbox ${rec.id} is ${now.status}`);
				// A cold boot from disk: a paused one's memory, and so its processes, are dropped.
				endProcesses(now);
				if (options.mounts !== undefined) now.mounts = options.mounts.map((mount) => ({ diskId: mount.disk, path: mount.path, subdirectory: mount.subdirectory, readOnly: Boolean(mount.readOnly), conditional: Boolean(mount.conditional) }));
				now.status = "running";
				return sandboxOf(now);
			},
			async pause() {
				calls.push(["pause", rec.id]);
				const now = record(rec.id);
				if (now.status === "pending") throw new ArchilApiError(409, "sandbox_pending", "a pending sandbox cannot pause");
				// Attached connections close; the processes stay for a reattach.
				closeConnections(fake.machines.get(now.machine));
				now.status = "paused";
				return sandboxOf(now);
			},
			async resume() {
				calls.push(["resume", rec.id]);
				const now = record(rec.id);
				if (now.status === "running") return sandboxOf(now);
				if (now.status !== "paused") throw new ArchilApiError(409, "sandbox_not_paused", `Sandbox ${rec.id} is ${now.status}, not paused`);
				now.status = "running";
				return sandboxOf(now);
			},
			async delete() {
				calls.push(["delete", rec.id]);
				const now = record(rec.id);
				endProcesses(now);
				now.status = "deleted";
				const m = fake.machines.get(now.machine);
				if (m) m.deleted = true;
			},
		};
		return sandbox;
	}

	const sandboxes = {
		async create(request = {}, options = {}) {
			calls.push(["create", structuredClone(request), structuredClone(options)]);
			const id = randomUUID();
			const m = fake.add({ labels: request.labels ?? {}, image: request.baseImage, network: request.network?.egress?.default === "deny" ? "none" : "open" });
			const mounts = (request.mounts ?? []).map((mount) => ({ diskId: mount.disk, path: mount.path ?? "/mnt/archil", ...(mount.subdirectory === undefined ? {} : { subdirectory: mount.subdirectory }), readOnly: Boolean(mount.readOnly), conditional: Boolean(mount.conditional) }));
			// Archil mounts the disk's subdirectory at its path: the machine's mount table shows it there.
			const at = mounts.find((mount) => mount.path === "/workspace");
			if (at) m.box.mounted = { disk: at.diskId, region, folder: at.subdirectory ?? "" };
			const rec = { id, name: request.name, labels: { ...(request.labels ?? {}) }, status: "running", vcpuCount: request.vcpuCount ?? 1, memSizeMiB: request.memSizeMiB ?? 2048, mounts, createdAt: now(), children: new Set(), machine: m.id, network: request.network, maxTtlSeconds: request.maxTtlSeconds, baseImage: request.baseImage };
			records.set(id, rec);
			return sandboxOf(rec);
		},
		async get(id) {
			calls.push(["get", id]);
			return sandboxOf(record(id));
		},
		async list(options = {}) {
			calls.push(["list", structuredClone(options)]);
			return [...records.values()].filter((rec) => rec.status !== "deleted").map(sandboxOf);
		},
	};

	class Archil {
		constructor(options = {}) {
			calls.push(["new", { ...options, apiKey: options.apiKey === undefined ? undefined : "<given>" }]);
			if (options.region !== region) throw new Error(`the fake account's key is for ${region}, not ${options.region}`);
			this.sandboxes = sandboxes;
		}
	}

	return {
		Archil,
		calls,
		records,
		fake,
		spawned,
		machineOf,
		/** Every call of a name, as recorded. */
		named: (name) => calls.filter(([what]) => what === name),
		/** Every real process this fake started, ended. */
		cleanup: () => {
			for (const child of spawned) child.kill("SIGKILL");
		},
	};
}
