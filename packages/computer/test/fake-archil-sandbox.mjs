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
//
// Its disks are maps of key to bytes, read and written from outside by diskFolder(), as the disk's file API does. A
// sandbox made with a disk's subdirectory at /workspace starts with that subdirectory's files there; what it writes there
// (by files.write, or by a program run with its cwd in /workspace, which runs for real on a copy of the folder) reaches
// the disk when the sandbox stops or is deleted, unless the fake is made to lose it (`loses`).
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fakeHost } from "./fake-host.mjs";
import { rootVerb } from "./fake-archil.mjs";
import { scriptOfWords } from "./fake-shell.mjs";

export const REGION = "aws-us-east-1";
export const DISK = "dsk-00000000000baf76";
export const KEY = "fake-test-key";
/** Where Archil mounts the run's folder in a sandbox. */
const WORKSPACE = "/workspace";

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
 * account this provider never made ({ name, labels, status }), which the listing shows; loses, true for a vendor whose
 * sandboxes' writes at /workspace never reach the disk: its stop and delete drop them.
 * The answer: Archil (the client class), calls (every client made and every call, in order: ["new", options],
 * ["create", request, options], ["get", id], ["list", options], ["run", id, command, options], ["stop", id],
 * ["start", id, options], ["pause", id], ["resume", id], ["delete", id]), records (each sandbox by id), fake (the fake
 * host), spawned (the real processes it started), machineOf(id), and diskFolder(), a fresh run folder on a disk.
 */
export function fakeArchil({ region = REGION, host: hostOptions = {}, others = [], loses = false } = {}) {
	const disks = new Map();
	/** Disk `id`'s files, by key. */
	const diskOf = (id) => disks.get(id) ?? disks.set(id, new Map()).get(id);
	const calls = [];
	const records = new Map();
	const spawned = new Set();
	/** The disk mount of the sandbox whose machine is m, or undefined. */
	const mountIn = (m) => [...records.values()].find((rec) => rec.machine === m.id)?.disk;
	/**
	 * A program run with its cwd in /workspace, on a machine that mounts a disk there: run for real in a copy of the
	 * machine's /workspace, whose files then replace the machine's (a file it removed is removed). Any other exec.run is
	 * the fake host's.
	 */
	const runInWorkspace = (m, { argv, cwd }) => {
		if (typeof cwd !== "string" || (cwd !== WORKSPACE && !cwd.startsWith(`${WORKSPACE}/`)) || mountIn(m) === undefined) return undefined;
		const dir = mkdtempSync(join(tmpdir(), "fake-archil-workspace-"));
		try {
			for (const [path, bytes] of m.files) {
				if (!path.startsWith(`${WORKSPACE}/`)) continue;
				const to = join(dir, path.slice(WORKSPACE.length + 1));
				// A key ending in / is a folder made from outside.
				mkdirSync(path.endsWith("/") ? to : dirname(to), { recursive: true });
				if (!path.endsWith("/")) writeFileSync(to, bytes);
			}
			const ran = spawnSync(argv[0], argv.slice(1), { cwd: join(dir, cwd.slice(WORKSPACE.length)), timeout: 10_000 });
			for (const path of [...m.files.keys()]) if (path.startsWith(`${WORKSPACE}/`)) m.files.delete(path);
			for (const name of readdirSync(dir, { recursive: true })) {
				const at = join(dir, name);
				if (statSync(at).isFile()) m.files.set(`${WORKSPACE}/${name}`, readFileSync(at));
			}
			const b64 = (bytes) => Buffer.from(bytes ?? []).toString("base64");
			return { exitCode: ran.status ?? 1, stdout: b64(ran.stdout), stderr: b64(ran.error ? ran.error.message : ran.stderr), timedOut: false, truncated: false };
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	};
	const fake = fakeHost({ execRun: runInWorkspace, ...hostOptions });
	/** What the sandbox wrote at /workspace, put on its disk's subdirectory (none where the fake loses it). */
	const flush = (rec) => {
		const m = fake.machines.get(rec.machine);
		if (rec.disk === undefined || m === undefined || loses) return;
		const disk = diskOf(rec.disk.disk);
		for (const [path, bytes] of m.files) if (path.startsWith(`${WORKSPACE}/`)) disk.set(`${rec.disk.folder}/${path.slice(WORKSPACE.length + 1)}`, bytes);
	};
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
				flush(now);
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
				flush(now);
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
			const at = mounts.find((mount) => mount.path === WORKSPACE);
			if (at) m.box.mounted = { disk: at.diskId, region, folder: at.subdirectory ?? "" };
			// The disk's subdirectory, as the sandbox finds it at /workspace from its first boot.
			const disk = at === undefined ? undefined : { disk: at.diskId, folder: at.subdirectory ?? "" };
			for (const [key, bytes] of disk === undefined ? [] : diskOf(disk.disk)) if (key.startsWith(`${disk.folder}/`)) m.files.set(`${WORKSPACE}/${key.slice(disk.folder.length + 1)}`, bytes);
			const rec = { id, name: request.name, labels: { ...(request.labels ?? {}) }, status: "running", vcpuCount: request.vcpuCount ?? 1, memSizeMiB: request.memSizeMiB ?? 2048, mounts, createdAt: now(), children: new Set(), machine: m.id, network: request.network, maxTtlSeconds: request.maxTtlSeconds, baseImage: request.baseImage, disk };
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
		/**
		 * A fresh run folder, agents/conformance/runs/<run>/work on disk `disk` (DISK by default), and the disk mount that
		 * reaches it: read and written from outside through the disk, as the disk's file API does (conformance RunFolder).
		 */
		diskFolder({ disk = DISK } = {}) {
			const run = `c${randomBytes(6).toString("hex")}`;
			const folder = `agents/conformance/runs/${run}/work`;
			const files = diskOf(disk);
			return {
				mount: { kind: "disk", disk, region, folder },
				run,
				read: async (path) => files.get(`${folder}/${path}`),
				write: async (path, data) => void files.set(`${folder}/${path}`, data),
				close: async () => {
					for (const key of [...files.keys()]) if (key.startsWith(`${folder}/`)) files.delete(key);
				},
			};
		},
		/** Every call of a name, as recorded. */
		named: (name) => calls.filter(([what]) => what === name),
		/** Every real process this fake started, ended. */
		cleanup: () => {
			for (const child of spawned) child.kill("SIGKILL");
		},
	};
}
