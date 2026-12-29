// A stand-in for the slice of Archil's SDK the live checks call (src/conformance/archil-live/vendor.ts), for tests with
// no account. Archil's rules are here: states and what each refuses, names taken once, a fork's inherited rule and
// labels, tokens checked when a connection opens, traffic that wakes, time limits. What runs in a sandbox is a machine's:
// localMachine runs the checks' own programs as processes of this machine, in a directory of its own, frozen by a pause
// and killed by a stop. What needs root or a network rule is answered here in words, never run.
// `faults` make the vendor misbehave, each the way one check must notice.
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export const KEY = "key-0123456789abcdef-made-up";
export const REGION = "aws-us-east-1";
export const GUEST = "/opt/agentrun-live";
const APP_PORTS = ["4170", "4171"];

export class ArchilApiError extends Error {
	constructor(status, code, message) {
		super(message);
		Object.assign(this, { status, code });
	}
}
const no = (status, code, message = code) => {
	throw new ArchilApiError(status, code, message);
};

/** A process's output as the SDK gives it: one iterator, then wait(). */
export function processOf(child) {
	const chunks = [];
	let wake = () => {};
	let ended;
	for (const stream of ["stdout", "stderr"]) child[stream]?.on("data", (data) => (chunks.push({ stream, data }), wake()));
	child.on("close", (code, signal) => ((ended = { status: signal ? "cancelled" : "completed", exitCode: code ?? 128 }), wake()));
	child.on("error", () => ((ended = { status: "failed", exitCode: 127 }), wake()));
	child.stdin?.on("error", () => {});
	return {
		output: {
			async *[Symbol.asyncIterator]() {
				for (;;) {
					while (chunks.length > 0) yield chunks.shift();
					if (ended) return;
					await new Promise((resolve) => (wake = resolve));
				}
			},
		},
		sendInput: (data) => new Promise((resolve) => child.stdin.write(data, () => resolve())),
		closeStdin: async () => void child.stdin.end(),
		kill: async () => void child.kill("SIGKILL"),
		disconnect: async () => {},
		wait: async () => ended ?? { status: "running" },
	};
}

/** A process that is only its answer: `answer(stdin)` gives { stdout, stderr, exitCode }. */
function saidProcess(answer) {
	let input = "";
	let told;
	const tell = () => (told ??= (async () => ({ stdout: "", stderr: "", exitCode: 0, ...(await answer(input)) }))());
	let closed = () => {};
	const whole = new Promise((resolve) => (closed = resolve));
	return {
		output: {
			async *[Symbol.asyncIterator]() {
				await Promise.race([whole, sleep(30)]);
				const { stdout, stderr } = await tell();
				if (stdout) yield { stream: "stdout", data: Buffer.from(stdout) };
				if (stderr) yield { stream: "stderr", data: Buffer.from(stderr) };
			},
		},
		sendInput: async (data) => void (input += Buffer.from(data).toString("utf8")),
		closeStdin: async () => closed(),
		kill: async () => {},
		disconnect: async () => void tell(),
		wait: async () => ({ status: "completed", exitCode: (await tell()).exitCode }),
	};
}

/** A command whose connection ends while its input is still on the way: the output fails first, the input after it. */
const droppedProcess = () => ({
	output: {
		async *[Symbol.asyncIterator]() {
			await sleep(5);
			throw new Error("the connection ended");
		},
	},
	sendInput: () => sleep(50).then(() => {
		throw new Error("the connection ended");
	}),
	closeStdin: async () => {},
	kill: async () => {},
	disconnect: async () => {},
	wait: () => new Promise(() => {}),
});

/** Below the range the system hands out by itself: a port from there could go to another listener before the app has it. */
const taking = new Set();
async function freePort() {
	for (;;) {
		const port = 20_000 + Math.floor(Math.random() * 12_000);
		if (taking.has(port)) continue;
		taking.add(port);
		const free = await new Promise((resolve) => {
			const server = createServer().once("error", () => resolve(false)).listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
		});
		if (free) return port;
	}
}
/** Settles once something listens on the port, or after ten seconds. */
async function listening(port) {
	for (let i = 0; i < 500; i++) {
		const up = await new Promise((resolve) => {
			const socket = connect(port, "127.0.0.1", () => (socket.destroy(), resolve(true))).once("error", () => resolve(false));
		});
		if (up) return;
		await sleep(20);
	}
}

/** The checks' programs as processes here. `box` is the sandbox it stands for (its rule, its boot, the faults). */
export function localMachine(box) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "archil-live-")));
	const children = new Set();
	const ports = new Map();
	const { faults } = box;
	let local = new Set();
	// The CPU test's four seconds of work are a tenth of one here.
	// And the app is open to this machine alone, never to the network it is on.
	const instead = [["--ms 4000", "--ms 100"], ["--local-port", "--host 127.0.0.1 --local-port"]];
	const here = (text) => {
		let out = text.replaceAll(GUEST, root).replaceAll("/proc/sys/kernel/random/boot_id", join(root, ".boot_id")).replaceAll("/proc/uptime", join(root, ".uptime")).replaceAll("/proc/meminfo", join(root, ".meminfo")).replaceAll("/dev/shm", join(root, ".shm"));
		for (const [theirs, ours] of instead) out = out.replaceAll(theirs, ours);
		// A sandbox sees its own processes alone, so a look through them here is through this one's groups (0: its own).
		out = out.replaceAll("pgrep -f", `pgrep -g ${[0, ...[...children].map(({ pid }) => pid)].join(",")} -f`);
		for (const [port, mine] of ports) out = out.replaceAll(`port ${port}`, `port ${mine}`);
		return out;
	};
	const signal = (name) => {
		for (const child of children) {
			try {
				process.kill(-child.pid, name);
			} catch {
				// It ended by itself.
			}
		}
	};
	/** How an attempt ends in a sandbox with this rule. */
	const outcomeOf = (attempt) => {
		if (local.has(attempt.id)) return faults.noLocalAnswer ? "silent" : "answered";
		const open = box.network.egress?.default !== "deny";
		if (faults.leaks?.({ id: attempt.id, denied: !open, forked: box.parent !== undefined, wakes: box.wakes })) return "answered";
		if (!open || ["metadata", "metadata-ipv6", "private-10", "private-172", "private-192", "gateway", "ipv6-tcp", "ipv6-udp"].includes(attempt.id)) return "silent";
		return faults.unreachable?.includes(attempt.id) ? "silent" : "answered";
	};
	// Commands that need root, a network rule or a package registry are answered in words.
	const said = [
		[/probe\.js try/, (_command, input) => ({ stdout: `${JSON.stringify({ result: JSON.parse(input).attempts.map((a) => ({ id: a.id, outcome: outcomeOf(a), detail: "said by the stand-in", ms: 1 })) })}\n` })],
		[/probe\.js answer/, () => void (local = new Set(JSON.parse(readFileSync(join(root, "local.json"), "utf8")).attempts.map(({ id }) => id)), writeFileSync(join(root, "local.log"), "answering\n"))],
		[/probe\.js twice/, () => {
			writeFileSync(join(root, "twice.log"), '{"progress":"first: HTTP/1.1 301"}\n{"result":{"first":"HTTP/1.1 301","second":"HTTP/1.1 301"}}\n');
		}],
		[/^id -u$/, () => ({ stdout: "0\n" })],
		[/^ip -4 route/, () => ({ stdout: "10.0.2.1\n" })],
		[/^hostname$/, () => ({ stdout: "the-sandbox\n" })],
		[/^sync$/, () => {}],
		// Archil's supervisor: a service starts at once, and again at every boot of a disk that holds it.
		[/archil services create/, () => {
			if (faults.noServices) return { stdout: "no archil command in the sandbox\n", exitCode: 1 };
			writeFileSync(service, "agentrun-live");
			serve();
			return { stdout: '{"name":"agentrun-live","enabled":true}\n' };
		}],
		[/^archil services/, (command) => {
			const [, verb] = /services (\S+)/.exec(command);
			if (verb === "--help") return { stdout: "create, list, delete\n" };
			if (verb === "list") return { stdout: existsSync(service) ? "agentrun-live active\n" : "none\n" };
			if (verb !== "delete") return { stderr: "no such command\n", exitCode: 2 };
			if (!faults.keepsServices) rmSync(service, { force: true });
		}],
		[/rc\.local .*\| sha256sum$/, () => ({ stdout: existsSync(join(root, "planted")) ? "all of it\n" : "nothing\n" })],
		[/rc\.local/, () => {
			writeFileSync(join(root, "planted"), "");
			return { stdout: "planted rc-local systemd\n" };
		}],
		[/boot\.js by-hand/, () => void mark("by-hand")],
		[/cat \/proc\/1\/comm/, () => ({ stdout: "init\nnode made-up-app.js\n" })],
		[/curl .*\/v2\/health/, async () => void (await listening(Number(ports.get("4170"))))],
		[/exec dockerd/, (command) => void (box.dockerGroup = /echo \$\$ > \/sys\/fs\/cgroup\/(\w+)\/cgroup\.procs\nexec dockerd/.exec(command)?.[1])],
		[/npm install|docker |dockerd|pkill|curl /, (command) => ({ stdout: /npmjs/.test(command) ? (box.network.egress?.default === "deny" ? "000" : "200") : "" })],
		[/-fixed /, async (command) => {
			const [, work] = /work\.js (\w+)-fixed/.exec(command);
			box.account.working++;
			await sleep(60);
			const crowded = box.account.working > 1;
			await sleep(20);
			box.account.working--;
			const slower = typeof faults.crowding === "function" ? faults.crowding(box, work) : (faults.crowding ?? 1.04);
			const noise = (faults.noise ?? 0) * (box.rounds = (box.rounds ?? 0) + 1);
			return { stdout: `${JSON.stringify({ result: { ms: (faults.speed?.(box) ?? 1) * (crowded ? 1_000 * slower : 1_000 + noise) } })}\n` };
		}],
		[/agentrun-serve\/package\.json/, () => ({ stdout: "9.9.9\n" })],
	];
	const service = join(root, "service");
	/** What a boot program of this name writes: that it started, then its tries as [age, outcome]. */
	const mark = (how, tries = []) => {
		if (faults.noMarks) return;
		mkdirSync(join(root, "marks"), { recursive: true });
		const lines = [{ how, bootId: box.bootId, uptime: 0.5 }, ...tries.map(([at, outcome]) => ({ id: "http", at, outcome, detail: "said by the stand-in" }))];
		writeFileSync(join(root, "marks", `${how}-${randomBytes(4).toString("hex")}.jsonl`), lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
	};
	/** The service's tries: no network at first, then by the rule. */
	const serve = () => {
		const out = faults.noRoute !== true && (box.network.egress?.default !== "deny" || faults.serviceLeaks?.(box));
		mark("archil-service", out ? [[0.5, "refused"], [1.3, "answered"]] : [[0.5, "refused"], [1.3, "silent"], ...(faults.serviceStops?.(box) ? [] : [[30.5, "silent"]])]);
	};
	const start = async (command, env) => {
		let line = here(command);
		if (/(^|[\s>"'])\/(etc|var|run)\//.test(line)) throw new Error(`the stand-in runs nothing that touches this machine: ${line.slice(0, 80)}`);
		if (faults.smallDisk && line.includes("work.js disk ")) line = `ulimit -f ${faults.smallDisk}; ${line}`;
		const child = spawn("sh", ["-c", line], { cwd: root, env: { PATH: `${dirname(process.execPath)}:${process.env.PATH}`, HOME: root, ...env }, detached: true });
		children.add(child);
		child.on("close", () => children.delete(child));
		return processOf(child);
	};
	return {
		root,
		async boot() {
			for (const port of APP_PORTS) ports.set(port, String(await freePort()));
			rmSync(join(root, ".shm"), { recursive: true, force: true });
			mkdirSync(join(root, ".shm"), { recursive: true });
			writeFileSync(join(root, ".boot_id"), `${box.bootId}\n`);
			writeFileSync(join(root, ".uptime"), "2.00 4.00\n");
			writeFileSync(join(root, ".meminfo"), `MemTotal: ${box.memSizeMiB * 1024} kB\nMemAvailable: ${box.memSizeMiB * 1024 * (faults.freeMemory ?? 1)} kB\n`);
			if (box.boots > 1 || box.parent !== undefined) for (const how of faults.startsAtBoot ?? []) mark(how);
			if (existsSync(service) && !faults.serviceStaysDown?.(box)) serve();
		},
		async run(command, { env = {} } = {}) {
			if (/exec .*agentrun-serve /.test(command)) return start(`exec node ${join(import.meta.dirname, "fixtures/tiny-agentrun.mjs")} --port 4170 ${faults.noContainer?.(box) ? "--on-the-host" : ""} ${box.dockerGroup === undefined ? "--no-swap-limit" : ""}`, env);
			const [, answer] = said.find(([pattern]) => pattern.test(command)) ?? [];
			if (answer !== undefined) return saidProcess((input) => answer(command, input));
			return start(command, env);
		},
		pause: async () => signal("SIGSTOP"),
		async resume() {
			signal(faults.losesProcess ? "SIGKILL" : "SIGCONT");
			// Lost before the wake is over, as a process that did not outlive a pause is.
			for (let i = 0; faults.losesProcess && children.size > 0 && i < 300; i++) await sleep(10);
			if (faults.losesFile) rmSync(join(root, "files"), { recursive: true, force: true });
		},
		async stop() {
			signal("SIGKILL");
			await sleep(20);
		},
		copyTo(other) {
			cpSync(root, other.root, { recursive: true });
			if (faults.forkLosesFiles) for (const name of ["marks", "planted", "service"]) rmSync(join(other.root, name), { recursive: true, force: true });
		},
		async upload(path, bytes, mode) {
			mkdirSync(dirname(here(path)), { recursive: true });
			writeFileSync(here(path), faults.corruptsUploads && bytes.length > 100_000 ? Buffer.concat([bytes.subarray(1), Buffer.from("x")]) : bytes, mode === undefined ? {} : { mode });
		},
		download: async (path) => readFileSync(here(path)),
		dial: async (port) => connect(Number(ports.get(String(port === 7340 ? 4170 : port)) ?? port), "127.0.0.1"),
		dispose() {
			signal("SIGKILL");
			rmSync(root, { recursive: true, force: true });
		},
	};
}

export function fakeArchilLive({ machine = localMachine, faults = {}, others = [], maxTtl = 86_400 } = {}) {
	const boxes = new Map();
	const servers = new Set();
	const tokens = new Map();
	const calls = [];
	const account = { working: 0 };
	let peak = 0;
	const log = (what, box) => {
		calls.push(`${what} ${box.name}`);
		peak = Math.max(peak, [...boxes.values()].filter(({ status }) => status === "running").length);
	};
	const find = (id) => boxes.get(id) ?? no(404, "sandbox_not_found");

	class Box {
		constructor({ name, labels = {}, vcpuCount = 1, memSizeMiB = 2048, maxTtlSeconds = maxTtl, onTimeout = "pause", network = {} }, parent) {
			Object.assign(this, { id: `sbx-${randomBytes(6).toString("hex")}`, name, labels, vcpuCount, memSizeMiB, maxTtlSeconds, onTimeout, network: structuredClone(network), parent, status: "pending", boots: 0, wakes: 0, sockets: new Set(), dropped: 0, answered: 0, faults, account });
			this.machine = machine(this);
			boxes.set(this.id, this);
		}
		async up() {
			this.bootId = faults.forkKeepsBoot && this.parent ? this.parent.bootId : randomUUID();
			this.boots++;
			await this.machine.boot();
			this.session();
		}
		session() {
			this.status = "running";
			this.renew();
		}
		/** A time limit of a minute is a second here, and starts over at each command, so that a slow machine's install does not
		 *  use it up. */
		renew() {
			clearTimeout(this.timer);
			this.timer = setTimeout(() => void this.end(), this.maxTtlSeconds === 60 ? 1_000 : this.maxTtlSeconds * 1000).unref();
		}
		async end() {
			if (this.status !== "running") return;
			if (this.onTimeout === "pause") return this.pause();
			await this.stop();
			this.remove();
		}
		async pause() {
			if (this.status === "paused") return;
			if (this.status !== "running") no(409, "sandbox_not_running");
			clearTimeout(this.timer);
			this.status = "pausing";
			if (faults.pauseCutsConnections) this.cut();
			// A pause that takes its time: it takes hold once so many requests have had their answer since, however slow this
			// machine is, or after two seconds if they never come.
			const until = this.answered + (faults.pauseAfterAnswers ?? 0);
			for (let i = 0; this.answered < until && i < 400; i++) await sleep(5);
			await this.machine.pause();
			this.status = "paused";
			if (this.wokenSoon) void this.wake();
		}
		/** Closes every connection from outside that is open now. */
		cut() {
			for (const socket of this.sockets) socket.destroy();
		}
		async resume() {
			if (this.status === "running") return;
			if (this.status !== "paused") no(409, "sandbox_not_paused");
			this.wakes++;
			await sleep(faults.slowWakeMs ?? 0);
			await this.machine.resume();
			this.session();
		}
		async stop() {
			if (this.status === "stopped") return;
			if (faults.neverStops?.(this)) no(500, "internal");
			clearTimeout(this.timer);
			this.status = "stopping";
			await this.machine.stop();
			this.status = "stopped";
		}
		async wake() {
			if (this.status === "paused") await this.resume();
			if (this.status === "stopped") await this.up();
		}
		remove() {
			if (!["stopped", "failed", "exited"].includes(this.status)) no(409, "sandbox_not_stopped");
			if ([...boxes.values()].some(({ parent }) => parent === this)) no(409, "sandbox_has_forks", "delete its forks first");
			if (faults.neverDeletes?.(this)) no(500, "internal");
			clearTimeout(this.timer);
			this.machine.dispose();
			// Archil takes a delete, lists the sandbox as on its way out, and lists it no more some time later.
			this.status = "deleting";
			if (faults.slowDeleteMs === undefined) boxes.delete(this.id);
			else setTimeout(() => boxes.delete(this.id), faults.slowDeleteMs).unref();
		}
	}

	/** What a caller holds: a copy of the fields, read again by refresh(), as the SDK's Sandbox is. */
	class Handle {
		constructor(box) {
			this.id = box.id;
			this.wakes = box.wakes;
			this.copy(box);
			this.files = {
				uploadFile: async (source, path, { mode } = {}) => {
					await (await this.awake()).machine.upload(path, Buffer.from(source), mode);
				},
				downloadFile: async (path, write) => {
					const bytes = await (await this.awake()).machine.download(path);
					for (let at = 0; at < bytes.length; at += 65_536) await write(bytes.subarray(at, at + 65_536));
				},
			};
		}
		copy({ name, status, labels, vcpuCount, memSizeMiB, maxTtlSeconds, onTimeout }) {
			Object.assign(this, { name, status, labels: { ...labels }, vcpuCount, memSizeMiB, maxTtlSeconds, onTimeout });
			return this;
		}
		async awake() {
			const box = find(this.id);
			await box.wake();
			box.renew();
			return box;
		}
		async refresh() {
			return this.copy(find(this.id));
		}
		async run(command, options) {
			const box = await this.awake();
			// The one connection a handle keeps died with the pause: what is sent into it is never answered.
			if (box.wakes !== this.wakes) return new Promise(() => {});
			if (faults.dropsCommand?.(command)) return droppedProcess();
			// The SDK's own words when the connection its commands go over ends.
			if (faults.losesConnection?.(command)) throw new Error("connection_closed: Error: Process connection failed");
			return box.machine.run(command, options);
		}
		async #do(what) {
			const box = find(this.id);
			log(what, box);
			await box[what]();
			return this.copy(box);
		}
		pause = () => this.#do("pause");
		resume = () => this.#do("resume");
		stop = () => this.#do("stop");
		async start() {
			await find(this.id).wake();
			return this.refresh();
		}
		async fork({ name, labels, wait: _wait }) {
			const source = find(this.id);
			taken(name);
			if (source.status === "running") no(409, "fork_of_running", "the checks fork stopped sandboxes");
			const box = new Box({ ...source, name, labels: labels ?? source.labels, network: faults.forkDropsRule ? {} : source.network, maxTtlSeconds: source.maxTtlSeconds }, source);
			log("fork", box);
			source.machine.copyTo(box.machine);
			if (faults.neverStarts?.(box)) box.status = "failed";
			else if (faults.staysPending?.(box)) box.status = "pending";
			else void sleep(faults.slowForkMs ?? 5).then(() => boxes.has(box.id) && box.up());
			return lost("fork", box);
		}
		async getNetwork() {
			return structuredClone(find(this.id).network);
		}
		async updateNetwork(network) {
			const box = find(this.id);
			if (box.status !== "running") no(409, "sandbox_not_running", "the sandbox is not running");
			if (!faults.ruleNotKept) box.network = structuredClone(network);
			return this.getNetwork();
		}
		async createPortToken(port) {
			const box = find(this.id);
			const token = `ptk_${randomBytes(16).toString("hex")}`;
			const id = `tok-${randomBytes(4).toString("hex")}`;
			tokens.set(token, { id, box, port });
			return { id, port, token, hostname: await gateway(box, port) };
		}
		async deletePortToken(id) {
			for (const [token, held] of tokens) if (held.id === id) tokens.delete(token);
			if (faults.deleteCutsConnections) find(this.id).cut();
		}
		async setTimeout({ timeoutSeconds }) {
			const box = find(this.id);
			if (timeoutSeconds > maxTtl) no(400, "invalid_request", `max_ttl_seconds is at most ${maxTtl}`);
			box.maxTtlSeconds = timeoutSeconds;
			if (box.status === "running") box.renew();
		}
		async delete() {
			const box = find(this.id);
			log("delete", box);
			box.remove();
		}
	}

	const taken = (name) => [...boxes.values()].some((box) => box.name === name) && no(409, "sandbox_name_conflict", `the name ${name} is taken`);
	/** The answer to a create or fork, or an error in its place though the work was done. */
	const lost = (what, box) => {
		if (faults.losesAnswer?.(what, box)) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
		return new Handle(box);
	};

	/** One port's public name, here a port of this machine: Archil's edge, which reads the first request's token alone. */
	async function gateway(box, port) {
		const server = createServer((socket) => {
			socket.on("error", () => {});
			if (box.parent !== undefined && box.dropped++ < (faults.dropsFirst ?? 0)) return void socket.destroy();
			box.sockets.add(socket);
			socket.on("close", () => box.sockets.delete(socket));
			let head = Buffer.alloc(0);
			const first = async (chunk) => {
				head = Buffer.concat([head, chunk]);
				if (!head.includes("\r\n\r\n")) return;
				socket.off("data", first);
				socket.pause();
				const token = /^x-archil-token: *(\S+)/im.exec(head.toString("latin1"))?.[1];
				const held = tokens.get(token);
				if ((held?.box !== box || held.port !== port) && !faults.anyToken) {
					box.answered++;
					return void socket.end("HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
				}
				await box.wake();
				const inside = await box.machine.dial(port);
				inside.on("error", () => socket.destroy());
				socket.on("close", () => inside.destroy());
				let asked = true;
				inside.on("data", () => {
					if (asked) box.answered++;
					asked = false;
				});
				inside.write(head);
				if (faults.buffersStreams) {
					// All of an answer at once, a while after its last piece.
					const pieces = [];
					let timer;
					inside.on("data", (data) => {
						pieces.push(data);
						clearTimeout(timer);
						timer = setTimeout(() => socket.write(Buffer.concat(pieces.splice(0))), 400);
					});
					inside.on("close", () => setTimeout(() => socket.destroy(), 500));
				} else inside.pipe(socket);
				if (!faults.buffersStreams) inside.on("close", () => socket.end());
				socket.on("data", (data) => {
					asked = true;
					if (faults.oldConnectionWakes?.(data.toString("latin1"))) void box.wake().catch(() => {});
					if (faults.pausingWakes && box.status === "pausing") box.wokenSoon = true;
					inside.write(data);
				});
				socket.resume();
			};
			socket.on("data", first);
		});
		servers.add(server);
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		return `127.0.0.1:${server.address().port}`;
	}

	class Archil {
		constructor({ apiKey, region }) {
			if (apiKey !== KEY || region !== REGION) no(401, "unauthorized", `the key ${apiKey} is not one of ours`);
		}
		sandboxes = {
			create: async (request) => {
				taken(request.name);
				if (faults.refusesCreates?.(request)) no(429, "no_capacity");
				if (faults.quotesKey) no(400, "bad", `Authorization: Bearer ${KEY} was not taken`);
				const box = new Box(request);
				log("create", box);
				void box.up();
				return lost("create", box);
			},
			get: async (id) => new Handle(find(id)),
			list: async ({ namePrefix = "" } = {}) => [...boxes.values()].filter(({ name }) => name.startsWith(namePrefix)).map((box) => new Handle(box)),
		};
	}
	for (const other of others) new Box(other).status = "stopped";
	return {
		Archil,
		baseOf: (hostname) => new URL(`http://${hostname}`),
		boxes,
		calls,
		tokens,
		get peak() {
			return peak;
		},
		names: () => [...boxes.values()].map(({ name }) => name),
		close() {
			for (const server of servers) server.close();
			for (const box of boxes.values()) {
				clearTimeout(box.timer);
				box.machine.dispose();
			}
			boxes.clear();
		},
	};
}
