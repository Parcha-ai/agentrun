// A fake of the slice of Archil's `disk` SDK the archil provider calls (src/archil.ts): `new Archil({ apiKey, region })`
// and its `sandboxes` (create, get, list), each Sandbox's run, start, stop, pause, resume, fork, setTimeout, delete, its
// outbound rule (getNetwork, updateNetwork) and its port tokens, and each process's output, sendInput, closeStdin, kill, disconnect and wait. It plays the vendor's sandboxes over the adapter's
// one fake host (fake-host.mjs): a sandbox is a fake machine, whose root shell runs the adapter's scripts (the Archil
// helper's verbs among them) and whose computerd answers the bridge, so the provider's create, files and delete go
// through computerd as they would in Archil. Any other command (a test's own `sh -c ...`, `cat`) runs as a real process
// on this machine, so exit codes, stderr, binary stdin and kill are real. Nothing reaches the network, and no SDK is
// loaded.
//
// A lasting sandbox's calls (src/archil-lasting.ts) can each lose their answer, or hang: fail(). Every sandbox handle is
// its own, as the SDK's are, with the fields it was read with.
//
// What it holds to, as the SDK's docs and the live run say (disk 1.15.1; aws-us-east-1, 12-03): a process runs only in a
// running sandbox; pause keeps every process and closes the attached connections, and a handle that ran a command before it runs none after it; stop ends every process and keeps the
// files; a missing sandbox is ArchilApiError 404; create refuses (400) a label value outside 1 to 63 of letters, digits and ._-, and more than 32 labels.
//
// The exec command: run() takes the provider's one command alone (argvOf), its argv and the exit mark's nonce in env.
// Each process plays that command's shell: once what it ran has ended and said all it had, the shell writes the mark
// (a NUL, the nonce, a space, the code and a newline) on stdout, then on stderr, and stays graceMs more before it exits.
// A shell that exits while its connection is attached ends what its command started, as live Archil does: init
// (computerd), the Archil client's mount and sync-serve. disconnect() detaches: the shell still exits, and what it
// started keeps running. A killed process writes no mark. `calls` records ["disconnect", sandbox, process] and
// ["exit", sandbox, process, { attached }] in the order they happen.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { fakeHost } from "./fake-host.mjs";
import { rootVerb } from "./fake-archil.mjs";
import { scriptOfWords } from "./fake-shell.mjs";

export const REGION = "aws-us-east-1";
export const DISK = "dsk-00000000000baf76";
export const KEY = "fake-test-key";
/** Archil's label rules on create (its 400, live 12-03): a value of 1 to 63 of these, at most 32 labels. */
export const ARCHIL_LABEL_VALUE = /^[A-Za-z0-9._-]{1,63}$/;
const ARCHIL_LABEL_COUNT = 32;
/** The env name of an exec's exit mark nonce, and the nonce's shape. */
export const EXIT_MARK = "AGENTRUN_EXIT_MARK";
const NONCE = /^agentrun-exit-[0-9a-f]{32}$/;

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
 * The one command this fake runs, for argv of `count` words, written out here on its own (not imported from the
 * provider), so a change to what the shell does shows as a refused command: the nonce and argv from env, all unset,
 * argv run as a child, its exit marked on stdout and then stderr, the shell kept 3 s, then its exit the command's.
 */
export function expectedCommand(count) {
	const names = Array.from({ length: count }, (_, i) => `AGENTRUN_ARGV_${i}`);
	return `m=$AGENTRUN_EXIT_MARK; set -- ${names.map((name) => `"$${name}"`).join(" ")}; unset AGENTRUN_EXIT_MARK ${names.join(" ")}; "$@"; r=$?; printf '\\000%s %d\\n' "$m" "$r"; printf '\\000%s %d\\n' "$m" "$r" >&2; sleep 3; exit "$r"`;
}

/**
 * The argv and exit mark nonce a command the provider gives run() carries in its env: AGENTRUN_ARGV_0..n and
 * AGENTRUN_EXIT_MARK, read back as a shell would run the one command this fake takes (expectedCommand). Any other
 * command, or a missing or malformed nonce, throws, so a provider that quotes argv into the command itself, or runs one
 * that marks no exit, never runs here.
 */
export function argvOf(command, env = {}) {
	const names = Object.keys(env)
		.filter((name) => /^AGENTRUN_ARGV_\d+$/.test(name))
		.sort((a, b) => Number(a.slice(13)) - Number(b.slice(13)));
	names.forEach((name, i) => {
		if (name !== `AGENTRUN_ARGV_${i}`) throw new Error(`run's env skips AGENTRUN_ARGV_${i}`);
	});
	if (names.length === 0 || command !== expectedCommand(names.length)) throw new Error(`the fake runs only the provider's argv-by-env command, not ${JSON.stringify(command)}`);
	const mark = env[EXIT_MARK];
	if (typeof mark !== "string" || !NONCE.test(mark)) throw new Error(`run's env gives no exit mark nonce (${EXIT_MARK}): ${JSON.stringify(mark)}`);
	return { argv: names.map((name) => env[name]), mark };
}

/** The adapter's own command argv is, by its kind (a root verb or a script's), or undefined for any other. */
const adapterKind = (argv) => rootVerb(argv) ?? scriptOfWords(argv)?.kind ?? (argv[2]?.includes("base64 -d") ? "upload" : argv[2]?.includes("touch") ? "touch" : undefined);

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

/** Ends a real process and every process of its group, the group it leads; one that has exited is left alone. */
function killGroup(child) {
	if (child.exitCode !== null || child.signalCode !== null) return;
	try {
		process.kill(-child.pid, "SIGKILL");
	} catch {
		child.kill("SIGKILL");
	}
}

/** A deferred: a promise and the hand that settles it. */
function deferred() {
	let resolve;
	const promise = new Promise((done) => (resolve = done));
	return { promise, resolve };
}

/**
 * The fake SDK. Options: region, the one the account's key is for (a client made for another is refused at its first
 * call, as Archil's per-region keys are); host, the fake host's options (fake-host.mjs); others, sandboxes of the
 * account this provider never made ({ name, labels, status }), which the listing shows; graceMs, how long a shell stays
 * after its exit marks (the command's 3 s, shorter here; only a host that never detaches waits on it); marks, how the
 * marks come: "split" (default: each mark in two chunks, stdout's and stderr's interleaved), "glued" (stdout's mark in
 * one chunk with the output's last stdout bytes) or "whole"; programs, what an image holds by its path: a function of
 * { argv, stdin (whole, once closed), sandbox (its record) } that answers { exitCode, stdout, stderr }; keys, the API
 * keys the account takes, every call of a client made with another refused 401 (default: any key).
 * The answer: Archil (the client class), calls (every client made and every call, in order: ["new", options],
 * ["create", request, options], ["get", id], ["list", options], ["run", id, command, options], ["kill", id, process],
 * ["disconnect", id, process], ["exit", id, process, { attached }], ["stop", id], ["pause", id],
 * ["resume", id], ["delete", id]), holdPauses (set true, a pause stays "pausing" until endPause(id), as Archil's first
 * pause of a large box does for minutes: pause() answers once paused, as the SDK's does, and until then resume, stop
 * and delete are refused 409 in Archil's words, a second pause taken), records (each sandbox by id), fake (the fake host), spawned (the real processes it
 * started), machineOf(id), exits(ms, which) (a promise of every shell exit pending now, or those which(state) keeps,
 * rejected after ms naming each shell still open; a shell's state is its command's kind, its sandbox, whether it is
 * attached and whether its process ended).
 * For lasting sandboxes: fail(name, { taken, status, times, hang, after }) makes the next `times` calls of that name throw
 * as the SDK does for a lost answer (no status, or the one given), after Archil took the call (taken) or before; with hang
 * the call answers only once the function fail() gives is called; `after` calls go through first. seed(fields) puts a
 * sandbox on the account as it is (services: what `archil services create` left in it, which its forks have too;
 * servicesSaid: { exitCode, stdout, stderr }, what Archil's tool answers of them instead), settle(id, status) moves one, and moves (set true) leaves each start, stop, pause and
 * resume in its passing state until settle. A failed sandbox starts from its disk, as Archil's docs say. lag (a number)
 * has that many reads after each start answer the sandbox as it was before it. onStart (a function) is called with a
 * sandbox's record once its start has been answered for, before anything reads it: what becomes of that start; and
 * onCreate with a new sandbox's, before its create answers. A pending sandbox's rule is answered in full, as Archil does
 * (live, 12-29).
 */
export function fakeArchil({ region = REGION, host: hostOptions = {}, others = [], graceMs = 1_000, marks = "split", programs = {}, keys } = {}) {
	const calls = [];
	const records = new Map();
	const spawned = new Set();
	const timers = new Set();
	/** Each shell not yet exited, by its exit promise: what it runs and how far it got. */
	const pending = new Map();
	const fake = fakeHost(hostOptions);
	const held = { pauses: false, moves: false, lag: 0 };
	/** What the next reads of a sandbox answer in place of what it is now, by its id (lag). */
	const behind = new Map();
	/** The faults waiting, by the call's name (fail). */
	const faults = new Map();
	/** The SDK's error for a request whose answer never came: no HTTP status. */
	const noAnswer = (status) => (status === undefined ? new TypeError("fetch failed") : new ArchilApiError(status, "internal_error", "Internal server error"));
	/** One call of the SDK's, with the fault set for it, if any. */
	async function faulty(name, call) {
		const fault = faults.get(name);
		if (fault === undefined || fault.after-- > 0) return call();
		if (--fault.times <= 0) faults.delete(name);
		if (fault.hang) {
			const answer = fault.taken ? await call() : undefined;
			await fault.hang;
			return fault.taken ? answer : call();
		}
		if (fault.taken) await call();
		throw noAnswer(fault.status);
	}
	/** Archil's 409s for a box whose pause is under way, in the words read live 12-22. */
	const stillPausing = () => new ArchilApiError(409, "conflict", "Sandbox is still pausing; retry once it is paused");
	const otherIntent = () => new ArchilApiError(409, "conflict", "Sandbox is already shutting down with a different lifecycle intent");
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
	/** A pause's or a stop's: every connection open to the sandbox ends, and no handle that had one opens it again. What ran
	 *  over one runs on, and no exit of it is read. */
	const endSession = (rec) => {
		rec.sessions = (rec.sessions ?? 0) + 1;
		for (const lose of rec.connections ?? []) lose();
		rec.connections = new Set();
	};
	const endProcesses = (rec) => {
		const m = fake.machines.get(rec.machine);
		endSession(rec);
		closeConnections(m);
		if (m) {
			m.init = undefined;
			m.processes = [];
			m.boot = randomUUID();
		}
		for (const child of rec.children) killGroup(child);
		rec.children.clear();
	};
	/** What an adapter command of this kind started, ended: the shell that ran it exited attached. */
	const endStarted = (m, kind) => {
		if (m === undefined) return;
		if (kind === "start") m.init = undefined;
		if (kind === "serve") m.box.served = false;
		if (kind === "mount") m.box.mounted = undefined;
	};

	for (const other of others) {
		const id = randomUUID();
		records.set(id, { id, name: other.name, labels: { ...(other.labels ?? {}) }, status: other.status ?? "running", vcpuCount: 1, memSizeMiB: 2048, createdAt: now(), children: new Set(), machine: undefined, network: undefined });
	}

	/** A sandbox on the account as given: by default one that denies all outbound traffic and pauses at its limit. */
	function seed(fields = {}) {
		const id = randomUUID();
		const network = fields.network ?? { egress: { default: "deny" } };
		const m = fake.add({ labels: fields.labels ?? {}, image: "seeded", network: network.egress?.default === "deny" ? "none" : "open" });
		const rec = { id, name: `seeded-${id.slice(0, 8)}`, labels: {}, status: "running", vcpuCount: 1, memSizeMiB: 2048, createdAt: now(), children: new Set(), machine: m.id, network, maxTtlSeconds: 86_400, idleTtlSeconds: 0, onTimeout: "pause", mounts: [], endpoints: [], ports: [], tokens: new Map(), services: [], ...fields };
		records.set(id, rec);
		return rec;
	}

	/**
	 * The command's shell around one inner process ({ output, code, kill, sendInput, closeStdin }, code a promise of its
	 * exit code, or undefined when it was killed): its output as it comes; then, unless killed, the exit marks; then the
	 * grace, after which the shell exits, ending what it started (`kind`) if still attached.
	 */
	function shell(rec, inner, mark, kind) {
		const id = randomUUID();
		const detach = deferred();
		const exit = deferred();
		let killed = false;
		let attached = true;
		/** Its connection, which a pause or a stop of the sandbox ends (endSession) while it runs on. */
		let connected = true;
		const lost = deferred();
		const lose = () => {
			connected = false;
			lost.resolve();
		};
		(rec.connections ??= new Set()).add(lose);
		let exited = false;
		void exit.promise.then(() => {
			exited = true;
			connected = false;
			rec.connections.delete(lose);
		});
		const gone = lost.promise.then(() => {
			throw new Error("Process connection closed before exit");
		});
		gone.catch(() => {});
		const markOf = (code, stream) => ({ stream, offset: 0, data: new Uint8Array(Buffer.from(`\0${mark} ${code}\n`, "latin1")) });
		const settled = inner.code.then((code) => {
			if (killed || code === undefined) {
				exit.resolve(undefined);
				return undefined;
			}
			// The marks are written: the shell stays graceMs, then exits.
			const timer = setTimeout(() => {
				timers.delete(timer);
				calls.push(["exit", rec.id, id, { attached }]);
				if (attached) endStarted(fake.machines.get(rec.machine), kind);
				exit.resolve(code);
			}, graceMs);
			timers.add(timer);
			return code;
		});
		const open = { kind: kind ?? "command", sandbox: rec.name, ended: false };
		pending.set(exit.promise, () => ({ ...open, attached }));
		void inner.code.then(() => (open.ended = true));
		void exit.promise.then(() => pending.delete(exit.promise));
		const output = {
			async *[Symbol.asyncIterator]() {
				let held;
				const inside = inner.output[Symbol.asyncIterator]();
				for (;;) {
					const { done, value: chunk } = await Promise.race([inside.next(), gone]);
					if (done) break;
					if (killed) return;
					if (marks === "glued" && chunk.stream === "stdout") {
						if (held) yield held;
						held = chunk;
						continue;
					}
					yield chunk;
				}
				const code = await Promise.race([settled, gone]);
				if (killed || code === undefined) {
					if (held) yield held;
					return;
				}
				const [out, err] = [markOf(code, "stdout"), markOf(code, "stderr")];
				const pieces =
					marks === "split"
						? [
								{ ...out, data: out.data.subarray(0, 9) },
								{ ...err, data: err.data.subarray(0, 4) },
								{ ...out, data: out.data.subarray(9) },
								{ ...err, data: err.data.subarray(4) },
							]
						: marks === "glued"
							? [{ ...out, data: new Uint8Array(Buffer.concat([Buffer.from(held?.data ?? []), Buffer.from(out.data)])) }, err]
							: [out, err];
				for (const piece of pieces) {
					if (!attached) return;
					yield piece;
				}
				// The shell's grace: the stream stays open until it exits, or the host detaches.
				await Promise.race([exit.promise, detach.promise, gone]);
			},
		};
		return {
			id,
			output,
			sendInput: (data) => inner.sendInput(typeof data === "string" ? Buffer.from(data) : data),
			closeStdin: () => inner.closeStdin(),
			get connected() {
				return connected;
			},
			kill: async () => {
				if (!exited && attached && !connected) {
					// The SDK opens a connection of its own for the kill then, and Archil wakes a paused sandbox for one (live, 12-29).
					calls.push(["connect", rec.id]);
					if (rec.status === "paused") rec.status = "running";
				}
				killed = true;
				calls.push(["kill", rec.id, id]);
				await inner.kill();
				exit.resolve(undefined);
			},
			disconnect: async () => {
				calls.push(["disconnect", rec.id, id]);
				attached = false;
				connected = false;
				detach.resolve();
			},
			wait: async () => {
				const code = await Promise.race([exit.promise, gone]);
				return killed || code === undefined ? { status: "cancelled", stdout: "", stderr: "" } : { status: code === 0 ? "completed" : "failed", exitCode: code, stdout: "", stderr: "" };
			},
		};
	}

	/** One process, under the command's shell: the fake host's (an adapter command) or a real one (anything else). */
	async function processOf(rec, argv, mark) {
		const kind = adapterKind(argv);
		if (kind !== undefined) {
			const proc = await fake.host.exec(rec.machine, argv, { timeoutMs: 2_000 });
			return shell(rec, { output: merged(proc.stdout, proc.stderr), code: proc.wait(), sendInput: (data) => proc.write(data), closeStdin: () => proc.end(), kill: () => proc.kill() }, mark, kind);
		}
		if (argv.join(" ") === "/opt/archil/archil-sandbox services list") {
			// Archil's own tool: a JSON array of the sandbox's services, or what the record has it write and exit with.
			const { exitCode = 0, stdout = `${JSON.stringify(rec.services ?? [])}\n`, stderr = "" } = rec.servicesSaid ?? {};
			const [out, err] = [new PassThrough(), new PassThrough()];
			out.end(stdout);
			err.end(stderr);
			return shell(rec, { output: merged(out, err), code: Promise.resolve(exitCode), sendInput: async () => {}, closeStdin: async () => {}, kill: async () => {} }, mark, undefined);
		}
		if (Object.hasOwn(programs, argv[0])) {
			const [out, err] = [new PassThrough(), new PassThrough()];
			const written = [];
			const closed = deferred();
			const killed = deferred();
			const code = Promise.race([
				closed.promise.then(async () => {
					const { exitCode = 0, stdout = "", stderr = "" } = await programs[argv[0]]({ argv, stdin: Buffer.concat(written).toString("utf8"), sandbox: rec });
					out.end(stdout);
					err.end(stderr);
					return exitCode;
				}),
				killed.promise,
			]);
			const kill = async () => {
				out.end();
				err.end();
				killed.resolve(undefined);
			};
			return shell(rec, { output: merged(out, err), code, sendInput: async (data) => void written.push(Buffer.from(data)), closeStdin: async () => closed.resolve(), kill }, mark, undefined);
		}
		if (argv[0] === "cat" && argv.length === 2 && argv[1].startsWith("/")) {
			// One file of the sandbox's own, read from its machine, never this host's.
			const bytes = fake.machines.get(rec.machine)?.files.get(argv[1]);
			const [out, err] = [new PassThrough(), new PassThrough()];
			if (bytes === undefined) err.end(`cat: ${argv[1]}: No such file or directory\n`);
			else err.end();
			out.end(bytes ?? Buffer.alloc(0));
			return shell(rec, { output: merged(out, err), code: Promise.resolve(bytes === undefined ? 1 : 0), sendInput: async () => {}, closeStdin: async () => {}, kill: async () => {} }, mark, undefined);
		}
		// A process group of its own, so a kill ends what it started too (a shell's sleep), as the sandbox's kill does.
		const child = spawn(argv[0], argv.slice(1), { stdio: ["pipe", "pipe", "pipe"], detached: true });
		spawned.add(child);
		rec.children.add(child);
		child.stdin.on("error", () => {});
		const code = new Promise((done) =>
			child.on("close", (exitCode) => {
				rec.children.delete(child);
				done(exitCode === null ? undefined : exitCode);
			}),
		);
		return shell(
			rec,
			{
				output: merged(child.stdout, child.stderr),
				code,
				sendInput: (data) => new Promise((done, fail) => child.stdin.write(Buffer.from(data), (error) => (error ? fail(error) : done()))),
				closeStdin: async () => void child.stdin.end(),
				kill: async () => killGroup(child),
			},
			mark,
			undefined,
		);
	}

	/** A Sandbox as the SDK gives one: its fields as last read, its calls reading the record live. */
	function sandboxOf(rec) {
		/** The session its one connection for commands was opened in, by its first command: a pause or a stop ends it for good. */
		let session;
		const sandbox = {
			id: rec.id,
			name: rec.name,
			labels: { ...rec.labels },
			status: rec.status,
			vcpuCount: rec.vcpuCount,
			memSizeMiB: rec.memSizeMiB,
			createdAt: rec.createdAt,
			...(rec.exitReason === undefined ? {} : { exitReason: rec.exitReason }),
			...(rec.finishedAt === undefined ? {} : { finishedAt: rec.finishedAt }),
			maxTtlSeconds: rec.maxTtlSeconds,
			idleTtlSeconds: rec.idleTtlSeconds ?? 0,
			onTimeout: rec.onTimeout,
			mounts: structuredClone(rec.mounts ?? []),
			...(rec.endpoints === undefined ? {} : { endpoints: structuredClone(rec.endpoints) }),
			async run(command, options = {}) {
				calls.push(["run", rec.id, command, structuredClone({ ...options })]);
				const now = record(rec.id);
				if (now.status !== "running") throw new ArchilApiError(409, "sandbox_not_running", `Sandbox ${rec.id} is ${now.status}, not running`);
				session ??= now.sessions ?? 0;
				if (session !== (now.sessions ?? 0)) throw new Error("the connection of this sandbox handle was closed");
				if (options.terminal) throw new Error("the fake runs no PTY: the provider asks for none");
				const { argv, mark } = argvOf(command, options.env);
				return processOf(now, argv, mark);
			},
			async start(options = {}) {
				calls.push(["start", rec.id]);
				const now = record(rec.id);
				if (now.status === "running") return sandboxOf(now);
				if (!["stopped", "failed", "exited"].includes(now.status)) throw new ArchilApiError(409, "conflict", `Sandbox ${rec.id} is ${now.status}, not stopped`);
				if (held.lag > 0) behind.set(rec.id, { reads: held.lag, as: { ...now } });
				now.status = held.moves && options.wait === false ? "pending" : "running";
				const answer = sandboxOf(now);
				held.started?.(now);
				return answer;
			},
			async stop(options = {}) {
				calls.push(["stop", rec.id]);
				const now = record(rec.id);
				if (now.status === "pausing") throw otherIntent();
				endProcesses(now);
				now.status = held.moves && options.wait === false ? "stopping" : "stopped";
				return sandboxOf(now);
			},
			async pause(options = {}) {
				calls.push(["pause", rec.id]);
				const now = record(rec.id);
				if (options.wait === false) {
					if (!["running", "pausing", "paused", "stopped"].includes(now.status)) throw new ArchilApiError(409, "conflict", `Sandbox ${rec.id} is ${now.status}`);
					if (now.status !== "running") return sandboxOf(now);
					endSession(now);
					now.status = held.moves ? "pausing" : "paused";
					return sandboxOf(now);
				}
				if (now.status === "pending") throw new ArchilApiError(409, "sandbox_pending", "a pending sandbox cannot pause");
				// Attached connections close; the processes stay for a reattach.
				endSession(now);
				if (now.status === "pausing") await now.paused.promise;
				else if (held.pauses) {
					now.status = "pausing";
					now.paused = deferred();
					await now.paused.promise;
				} else now.status = "paused";
				return sandboxOf(now);
			},
			async resume(options = {}) {
				calls.push(["resume", rec.id]);
				const now = record(rec.id);
				if (now.status === "running") return sandboxOf(now);
				if (now.status === "pausing") throw stillPausing();
				if (now.status !== "paused") throw new ArchilApiError(409, "sandbox_not_paused", `Sandbox ${rec.id} is ${now.status}, not paused`);
				if (held.resuming) await held.resuming;
				now.status = held.moves && options.wait === false ? "pending" : "running";
				held.resumed?.();
				return sandboxOf(now);
			},
			async setTimeout(options) {
				calls.push(["setTimeout", rec.id, options]);
				const now = record(rec.id);
				if (now.status !== "running") throw new Error("only a running sandbox takes a new timeout");
				if (now.timeoutError) throw now.timeoutError;
				now.maxTtlSeconds = options.timeoutSeconds;
				now.idleTtlSeconds = options.idleTtlSeconds;
				return sandboxOf(now);
			},
			/** As the SDK's: a pause of the source first, which leaves a stopped one as it is and takes a running one's memory. */
			async fork({ name, labels } = {}) {
				calls.push(["fork", rec.id, structuredClone({ name, labels })]);
				const source = record(rec.id);
				const memory = source.status === "running";
				if ([...records.values()].some((other) => other.name === name && other.status !== "deleted")) throw new ArchilApiError(409, "sandbox_name_conflict", `Sandbox name ${name} is already in use`);
				const { network, vcpuCount, memSizeMiB, maxTtlSeconds, idleTtlSeconds, onTimeout, mounts, services, servicesSaid } = structuredClone({ ...source, children: undefined, tokens: undefined, paused: undefined });
				const made = seed({ name, labels: { ...(labels ?? source.labels) }, status: held.moves ? "pending" : "running", network, vcpuCount, memSizeMiB, maxTtlSeconds, idleTtlSeconds, onTimeout, mounts, services, servicesSaid, forkedFrom: memory ? "memory" : "disk" });
				// Its disk is the source's: its files, the daemon installed there, and what the source's machine reads of itself.
				const [from, to] = [fake.machines.get(source.machine), fake.machines.get(made.machine)];
				if (from.daemon !== undefined) to.daemon = { ...from.daemon };
				to.files = new Map(from.files);
				to.box = structuredClone(from.box);
				return sandboxOf(made);
			},
			async getNetwork() {
				calls.push(["getNetwork", rec.id]);
				return structuredClone(record(rec.id).network ?? { egress: { default: "allow" } });
			},
			async updateNetwork(network) {
				calls.push(["updateNetwork", rec.id, structuredClone(network)]);
				const now = record(rec.id);
				if (now.status !== "running") throw new ArchilApiError(409, "sandbox_not_running", `Sandbox ${rec.id} is ${now.status}, not running`);
				if (!now.keepsRule) now.network = structuredClone(network);
				return structuredClone(now.network);
			},
			async listPorts() {
				calls.push(["listPorts", rec.id]);
				return structuredClone(record(rec.id).ports ?? []);
			},
			async createPortToken(port, options = {}) {
				calls.push(["createPortToken", rec.id, port, structuredClone(options)]);
				const now = record(rec.id);
				const id = randomUUID();
				now.tokens.set(id, { id, port });
				return { id, port, hostname: `${port}-${rec.id}.${region}.archil.app`, token: `port-secret-${id}` };
			},
			async listPortTokens() {
				calls.push(["listPortTokens", rec.id]);
				return [...record(rec.id).tokens.values()].map((token) => ({ ...token }));
			},
			async deletePortToken(token) {
				calls.push(["deletePortToken", rec.id, token]);
				if (!record(rec.id).tokens.delete(token)) throw new ArchilApiError(404, "port_token_not_found", `Port token ${token} not found`);
			},
			async delete() {
				calls.push(["delete", rec.id]);
				const now = record(rec.id);
				if (now.status === "pausing") throw otherIntent();
				endProcesses(now);
				// holdDeletes: the delete is taken, and the sandbox reads as it did for as long as the test looks.
				if (held.deletes) return;
				now.status = "deleted";
				const m = fake.machines.get(now.machine);
				if (m) m.deleted = true;
			},
		};
		for (const name of ["start", "stop", "pause", "resume", "fork", "setTimeout", "getNetwork", "updateNetwork", "createPortToken", "listPortTokens", "deletePortToken", "delete"]) {
			const call = sandbox[name].bind(sandbox);
			sandbox[name] = (...args) => faulty(name, () => call(...args));
		}
		return sandbox;
	}

	const sandboxes = {
		create: (request = {}, options = {}) =>
			faulty("create", async () => {
				calls.push(["create", structuredClone(request), structuredClone(options)]);
				const labels = Object.entries(request.labels ?? {});
				if (labels.length > ARCHIL_LABEL_COUNT) throw new ArchilApiError(400, "invalid_request", `at most ${ARCHIL_LABEL_COUNT} labels`);
				for (const [key, value] of labels) {
					if (typeof value !== "string" || !ARCHIL_LABEL_VALUE.test(value)) throw new ArchilApiError(400, "invalid_request", `label ${key}: value must be 1-63 characters of letters, digits, '.', '_' or '-'`);
				}
				const id = randomUUID();
				const m = fake.add({ labels: request.labels ?? {}, image: request.baseImage, network: request.network?.egress?.default === "deny" ? "none" : "open" });
				const rec = { id, name: request.name, labels: { ...(request.labels ?? {}) }, status: "running", vcpuCount: request.vcpuCount ?? 1, memSizeMiB: request.memSizeMiB ?? 2048, createdAt: now(), children: new Set(), machine: m.id, network: request.network, maxTtlSeconds: request.maxTtlSeconds, idleTtlSeconds: request.idleTtlSeconds, onTimeout: request.onTimeout, baseImage: request.baseImage, tokens: new Map() };
				records.set(id, rec);
				held.created?.(rec);
				return sandboxOf(rec);
			}),
		get: (id) =>
			faulty("get", async () => {
				calls.push(["get", id]);
				const old = behind.get(id);
				return sandboxOf(old !== undefined && old.reads-- > 0 ? old.as : record(id));
			}),
		list: (options = {}) =>
			faulty("list", async () => {
				calls.push(["list", structuredClone(options)]);
				return [...records.values()].filter((rec) => rec.status !== "deleted" && (rec.name ?? "").startsWith(options.namePrefix ?? "")).map(sandboxOf);
			}),
	};

	const denied = async () => {
		throw new ArchilApiError(401, "unauthorized", "Invalid API key");
	};

	class Archil {
		constructor(options = {}) {
			calls.push(["new", { ...options, apiKey: options.apiKey === undefined ? undefined : "<given>" }]);
			if (options.region !== region) throw new Error(`the fake account's key is for ${region}, not ${options.region}`);
			this.sandboxes = keys === undefined || keys.includes(options.apiKey) ? sandboxes : { create: denied, get: denied, list: denied };
		}
	}

	return {
		Archil,
		calls,
		records,
		fake,
		spawned,
		machineOf,
		seed,
		settle: (id, status) => void (records.get(id).status = status),
		fail: (name, { taken = false, status, times = 1, hang = false, after = 0 } = {}) => {
			const gate = hang ? deferred() : undefined;
			faults.set(name, { taken, status, times, after, hang: gate?.promise });
			return () => gate?.resolve();
		},
		set moves(hold) {
			held.moves = hold;
		},
		set lag(reads) {
			held.lag = reads;
		},
		set onStart(hook) {
			held.started = hook;
		},
		set onCreate(hook) {
			held.created = hook;
		},
		/** Called as a resume takes, before it answers. */
		set onResume(hook) {
			held.resumed = hook;
		},
		/** A promise each resume waits for before it takes, as one Archil is slow over does. */
		set slowResume(until) {
			held.resuming = until;
		},
		set holdDeletes(hold) {
			held.deletes = hold;
		},
		set holdPauses(hold) {
			held.pauses = hold;
		},
		/** The pause of `id` under way, ended: the box reads paused. */
		endPause: (id) => {
			const rec = record(id);
			rec.status = "paused";
			rec.paused.resolve();
		},
		/** Every call of a name, as recorded. */
		named: (name) => calls.filter(([what]) => what === name),
		/** Every shell exit pending now, settled: each process's grace run out. A shell that never exits fails it in words. */
		exits: (ms = 20_000, which = () => true) => {
			const now = [...pending].filter(([, state]) => which(state()));
			let timer;
			const late = new Promise((_, fail) => {
				timer = setTimeout(() => {
					const open = now.filter(([promise]) => pending.has(promise)).map(([, state]) => state());
					fail(new Error(`${open.length} shell(s) still open after ${ms} ms: ${JSON.stringify(open)}`));
				}, ms);
			});
			return Promise.race([Promise.all(now.map(([promise]) => promise)), late]).finally(() => clearTimeout(timer));
		},
		/** Every real process this fake started, ended, and every shell's grace timer cleared. */
		cleanup: () => {
			for (const child of spawned) killGroup(child);
			for (const timer of timers) clearTimeout(timer);
			timers.clear();
		},
	};
}
