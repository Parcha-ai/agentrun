// What the live checks make on the account, and how it goes away again. One Lab per check: it names and labels every
// sandbox with the run's id, holds the number running at once to a cap, bounds every SDK call (the SDK takes no timeout
// of its own), looks a sandbox up by name when a create's answer was lost, and cleans up only what carries this run's
// name and label. The account may be shared: nothing here lists by anything wider, or deletes by anything less.
import { setTimeout as sleepFor } from "node:timers/promises";
import { CallFailed, cut, DENY, deniesAll, type LiveClient, type LiveCreate, type LiveNetwork, type LiveSandbox, lostConnection, type Redactor, statusOf, tail, unknownResult, wordsOf } from "./vendor.js";

/** Every sandbox of a run is named with this and the run's id. Never the provider's own prefix (`computer-`): its
 *  sweeps would take ours for its own. */
export const NAME_PREFIX = "agentrun-live-";
/** The label that holds the run's id, on every sandbox and fork. Clean-up needs it and the name both. */
export const LIVE_LABEL = "agentrun.live";
export const namePrefix = (run: string): string => `${NAME_PREFIX}${run}-`;

/** How long the checks wait and how often they look. Tests give shorter ones. */
export interface Timing {
	/** Between two reads of a sandbox's state. */
	pollMs: number;
	/** The most one SDK call may take. */
	callMs: number;
	/** The most a sandbox may take to reach a state. */
	stateMs: number;
	/** How long a sandbox whose create got no answer is looked for by name. */
	lookupMs: number;
	/** The most the app may take to answer from outside. */
	answerMs: number;
	/** How long one late request waits for an answer it should not get. */
	lateMs: number;
	/** How long a paused sandbox is watched after the last late request. */
	quietMs: number;
	/** The most one round of clean-up waits for what is left to go. */
	cleanMs: number;
	/** How long one outbound attempt waits for an answer. */
	probeMs: number;
	/** How long a fork is watched for programs that start by themselves. */
	bootWatchMs: number;
}
export const TIMING: Timing = { pollMs: 250, callMs: 120_000, stateMs: 300_000, lookupMs: 30_000, answerMs: 300_000, lateMs: 10_000, quietMs: 30_000, cleanMs: 300_000, probeMs: 6_000, bootWatchMs: 20_000 };

export class TimedOut extends Error {}
/** A create or a fork that may still come true: no answer came, and nothing of its name was there. */
class Unsettled extends Error {}

/** The promise's value, or a TimedOut naming `what` after ms, or the signal's reason. What it waited for goes on. */
export async function bounded<T>(work: Promise<T>, ms: number, what: string, signal?: AbortSignal): Promise<T> {
	work.catch(() => {});
	const done = new AbortController();
	const late = sleepFor(ms, undefined, { signal: done.signal }).then(() => {
		throw new TimedOut(`${what} took more than ${Math.round(ms / 1000)} s`);
	});
	late.catch(() => {});
	const stopped = new Promise<never>((_, reject) => {
		if (signal === undefined) return;
		const stop = () => reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason)));
		if (signal.aborted) stop();
		else signal.addEventListener("abort", stop, { once: true, signal: done.signal });
	});
	try {
		return await Promise.race([work, late, stopped]);
	} finally {
		done.abort();
	}
}

/** One call to the vendor, bounded, whose failure says which call it was. */
export function calling<T>(what: string, work: () => Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
	const named = (async () => {
		try {
			return await work();
		} catch (error) {
			throw error instanceof CallFailed ? error : new CallFailed(what, error);
		}
	})();
	return bounded(named, ms, what, signal);
}

export interface LabOptions {
	client: LiveClient;
	/** The run's id: 12 hex characters. */
	run: string;
	/** The check's id, in every name it makes. */
	check: string;
	image: string;
	/** Archil's own limit on each sandbox's session, after which it deletes it. */
	ttlSeconds: number;
	/** The most sandboxes of the run that may be up at once. */
	maxRunning: number;
	/** How many of the run are up already, left by an earlier check. */
	elsewhere?: number;
	signal: AbortSignal;
	log(line: string): void;
	redactor: Redactor;
	timing: Timing;
	/** The address of a port's host name; default its https one. A test's stand-in answers on this machine. */
	baseOf?(hostname: string): URL;
}

export interface Size {
	cpus: number;
	memoryGb: number;
}

export interface Ran {
	exitCode: number;
	stdout: string;
	stderr: string;
	/** From the call to the exit, ms. */
	ms: number;
}

export interface ExecOptions {
	env?: Record<string, string>;
	timeoutMs?: number;
	input?: Uint8Array;
	/** Each whole line of stdout as it comes. */
	onLine?(line: string): void;
	/** Take an exit code other than 0: without it that is an error. */
	anyExit?: true;
	/** It changes nothing, so it is sent again when its connection is lost, and counted (Lab.repeats). */
	safe?: true;
}

/** How often a call that may be repeated is sent, at the most. */
const SENDS = 3;

/** A way into one port: Archil's token for it, and where it answers. */
export interface Door {
	id: string;
	base: URL;
	token: string;
}

/** The states a delete needs no stop before. */
const INACTIVE = new Set(["stopped", "exited", "failed", "deleting", "deleted"]);
const GONE = new Set(["deleting", "deleted"]);

/** One sandbox of the run, with every call bounded. */
export class Box {
	readonly name: string;
	sandbox: LiveSandbox;
	/** Its settings as Archil first gave them, before this file changed any. */
	readonly born: Pick<LiveSandbox, "vcpuCount" | "memSizeMiB" | "maxTtlSeconds" | "onTimeout">;
	readonly #lab: Lab;
	constructor(lab: Lab, sandbox: LiveSandbox) {
		this.#lab = lab;
		this.sandbox = sandbox;
		const { vcpuCount, memSizeMiB, maxTtlSeconds, onTimeout } = sandbox;
		this.born = { vcpuCount, memSizeMiB, maxTtlSeconds, onTimeout };
		this.name = sandbox.name;
	}

	/** One SDK call, held to the lab's bound and its signal. */
	call<T>(what: string, work: () => Promise<T>, ms: number = this.#lab.options.timing.callMs): Promise<T> {
		return calling(`${what} of ${this.name}`, work, ms, this.#lab.options.signal);
	}

	/** A call that leaves the same behind however often it is made: made again when its connection is lost, and counted. */
	async #safely<T>(what: string, work: () => Promise<T>): Promise<T> {
		for (let sent = 1; ; sent++) {
			try {
				return await work();
			} catch (error) {
				if (sent === SENDS || !lostConnection(error)) throw error;
				this.#lab.again(`${what} of ${this.name}`, error);
			}
		}
	}

	/** The state Archil gives now. Reading it wakes nothing. */
	async status(): Promise<string> {
		await this.call("the read", () => this.sandbox.refresh());
		return this.sandbox.status;
	}

	/**
	 * A new handle of the SDK's, for after a wake: a handle keeps one connection for its commands, the pause ended the far
	 * side of it, and a command sent into it would wait for an answer that cannot come.
	 */
	async renew(): Promise<void> {
		this.sandbox = await this.call("the read", () => this.#lab.options.client.sandboxes.get(this.sandbox.id));
	}

	/** Waits until Archil reads the sandbox in this state; a state it cannot leave by itself ends the wait at once. */
	async until(want: string, ms: number = this.#lab.options.timing.stateMs): Promise<void> {
		const end = performance.now() + ms;
		for (;;) {
			const status = await this.status();
			if (status === want) return;
			if ((status === "failed" || status === "deleted" || status === "exited") && want !== status) throw new Error(`${this.name} is ${status}, not ${want}${this.sandbox.exitReason ? ` (${this.sandbox.exitReason})` : ""}`);
			if (performance.now() > end) throw new TimedOut(`${this.name} is still ${status}, not ${want}, after ${Math.round(ms / 1000)} s`);
			await this.#lab.pause();
		}
	}

	/**
	 * A shell command as the image's user, root on Archil's own: its output, exit code and time. Archil ends what a command
	 * started when the command exits, so a program meant to stay is launched (launch) and never sent to the background here.
	 */
	exec(command: string, options: ExecOptions = {}): Promise<Ran> {
		const what = `the command ${JSON.stringify(cut(command, 120))}`;
		return options.safe === true ? this.#safely(what, () => this.#exec(what, command, options)) : this.#exec(what, command, options);
	}
	async #exec(what: string, command: string, { env, timeoutMs = 60_000, input, onLine, anyExit }: ExecOptions): Promise<Ran> {
		const from = performance.now();
		const proc = await this.call(`the start of ${what}`, () => this.sandbox.run(command, { collectOutput: false, ...(env === undefined ? {} : { env }) }));
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		let line = "";
		const read = (async () => {
			const text = new TextDecoder();
			for await (const { stream, data } of proc.output) {
				(stream === "stdout" ? out : err).push(Buffer.from(data));
				if (onLine === undefined || stream !== "stdout") continue;
				const lines = (line + text.decode(data, { stream: true })).split("\n");
				line = lines.pop() ?? "";
				for (const whole of lines) onLine(whole);
			}
			return proc.wait();
		})();
		// It may fail while the input is still being sent, with nobody waiting for it yet.
		read.catch(() => {});
		try {
			if (input !== undefined) await this.call(`${what}'s stdin`, () => proc.sendInput(input), timeoutMs);
			if (input !== undefined) await this.call(`${what}'s stdin`, () => proc.closeStdin());
			const end = await this.call(what, () => read, timeoutMs);
			const ran: Ran = { exitCode: end.exitCode ?? -1, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), ms: performance.now() - from };
			if (end.status !== "completed" && end.exitCode === undefined) throw new Error(`${what} ended ${end.status}${end.exitReason ? ` (${end.exitReason})` : ""}`);
			if (ran.exitCode !== 0 && anyExit !== true) throw new Error(`${what} exited ${ran.exitCode}: ${tail((ran.stderr || ran.stdout).trim(), 400)}`);
			return ran;
		} catch (error) {
			void bounded(proc.kill(), 5_000, "the kill").catch(() => {});
			throw error;
		}
	}

	/** Starts a program that stays: Archil keeps what a command started when the connection leaves before it ends. */
	async launch(command: string, env?: Record<string, string>): Promise<void> {
		const what = `the program ${JSON.stringify(cut(command, 120))}`;
		const proc = await this.call(`the start of ${what}`, () => this.sandbox.run(command, { collectOutput: false, ...(env === undefined ? {} : { env }) }));
		await this.call(`letting go of ${what}`, () => proc.disconnect());
	}

	async put(path: string, bytes: Uint8Array, mode?: number): Promise<void> {
		const what = `the upload of ${path}`;
		await this.#safely(what, () => this.call(what, () => this.sandbox.files.uploadFile(bytes, path, mode === undefined ? {} : { mode }), this.#lab.options.timing.stateMs));
	}
	async get(path: string): Promise<Buffer> {
		const what = `the download of ${path}`;
		return this.#safely(what, async () => {
			const chunks: Buffer[] = [];
			await this.call(what, () => this.sandbox.files.downloadFile(path, (chunk) => void chunks.push(Buffer.from(chunk))), this.#lab.options.timing.stateMs);
			return Buffer.concat(chunks);
		});
	}

	/** Sets "deny everything", then reads it back by a call of its own: the rule as Archil holds it, never as it was sent. */
	async deny(): Promise<LiveNetwork> {
		await this.call("the network rule's update", () => this.sandbox.updateNetwork(DENY));
		const read = await this.network();
		if (!deniesAll(read)) throw new Error(`${this.name}: the rule reads ${JSON.stringify(read)} after "deny" was set`);
		return read;
	}
	network(): Promise<LiveNetwork> {
		return this.call("the read of the network rule", () => this.sandbox.getNetwork());
	}

	async pause(ms?: number): Promise<void> {
		await this.call("the pause", () => this.sandbox.pause(), this.#lab.options.timing.stateMs);
		await this.until("paused", ms);
		this.#lab.running.delete(this.name);
	}
	async resume(): Promise<void> {
		this.#lab.take(this.name);
		await this.call("the resume", () => this.sandbox.resume(), this.#lab.options.timing.stateMs);
		await this.renew();
		await this.until("running");
	}
	async stop(): Promise<void> {
		await this.call("the stop", () => this.sandbox.stop(), this.#lab.options.timing.stateMs);
		await this.until("stopped");
		this.#lab.running.delete(this.name);
	}
	async start(): Promise<void> {
		this.#lab.take(this.name);
		await this.call("the start", () => this.sandbox.start(), this.#lab.options.timing.stateMs);
		await this.renew();
		await this.until("running");
	}
	/** Stops and deletes it now, to make room for the next: clean-up would do it at the check's end. */
	async remove(): Promise<void> {
		await this.stop();
		await this.call("the delete", () => this.sandbox.delete());
	}

	/** Archil's token for one port, good for longer than the check may take. Its secret goes to the redactor before anything else can hold it. */
	async open(port: number): Promise<Door> {
		const made = await this.call("the port token", () => this.sandbox.createPortToken(port, { ttl: `${Math.ceil(this.#lab.options.ttlSeconds / 3600) + 1}h` }));
		this.#lab.options.redactor.add(made.token);
		const { baseOf = (hostname: string) => new URL(`https://${hostname}`) } = this.#lab.options;
		return { id: made.id, base: baseOf(made.hostname), token: made.token };
	}
	async shut(door: Door): Promise<void> {
		await this.call("the port token's delete", () => this.sandbox.deletePortToken(door.id));
	}
}

/** A create or a fork whose answer never came, and what the look by name found. */
export interface LostAnswer {
	name: string;
	what: string;
	words: string;
	found: boolean;
}

/** A call made again, and why. */
export interface Repeat {
	what: string;
	words: string;
	times: number;
}

export class Lab {
	readonly options: LabOptions;
	/** The names that run now, as far as this check's own calls say. */
	readonly running = new Set<string>();
	readonly lost: LostAnswer[] = [];
	/** Every call that was made again after it failed on the way: a run that needed one says so. */
	readonly repeats: Repeat[] = [];
	made = 0;
	#closed = false;
	readonly #making = new Set<Promise<unknown>>();

	constructor(options: LabOptions) {
		this.options = options;
	}

	/** One polling step. */
	async pause(ms: number = this.options.timing.pollMs): Promise<void> {
		await sleepFor(ms, undefined, { signal: this.options.signal });
	}

	/** Counts one call made again, and says so. */
	again(what: string, error: unknown): void {
		const words = wordsOf(error);
		this.options.log(`${what} is asked again: ${words}`);
		const same = this.repeats.find((one) => one.what === what && one.words === words);
		if (same === undefined) this.repeats.push({ what, words, times: 1 });
		else same.times++;
	}

	/** How many more may run now. */
	get room(): number {
		return this.options.maxRunning - (this.options.elsewhere ?? 0) - this.running.size;
	}
	take(name: string): void {
		if (this.#closed) throw new Error("the check has ended: nothing more is made or woken");
		if (this.running.has(name)) return;
		if (this.room <= 0) throw new Error(`${this.options.maxRunning - this.room} sandboxes run already, the cap (--max-running ${this.options.maxRunning})`);
		this.running.add(name);
	}

	#next(role: string): { name: string; labels: Record<string, string> } {
		const { run, check } = this.options;
		const name = `${namePrefix(run)}${check}-${++this.made}`;
		this.take(name);
		return { name, labels: { [LIVE_LABEL]: run, [`${LIVE_LABEL}.check`]: check, [`${LIVE_LABEL}.role`]: role } };
	}

	/** A new sandbox, running. `network` is its rule from birth; without one Archil lets everything out. */
	async create(role: string, size: Size, { network, onTimeout = "delete", ttlSeconds = this.options.ttlSeconds }: { network?: LiveNetwork; onTimeout?: LiveCreate["onTimeout"]; ttlSeconds?: number } = {}): Promise<Box> {
		const { name, labels } = this.#next(role);
		this.options.log(`making ${name} (${role}, ${size.cpus} vCPU, ${size.memoryGb} GB)`);
		const request: LiveCreate = {
			name,
			labels,
			baseImage: this.options.image,
			vcpuCount: size.cpus,
			memSizeMiB: Math.round(size.memoryGb * 1024),
			maxTtlSeconds: ttlSeconds,
			// Off: a program with no command attached would be paused, or deleted, in the middle of a check.
			idleTtlSeconds: 0,
			onTimeout,
			...(network === undefined ? {} : { network }),
		};
		return this.#settle(name, "the create", () => this.options.client.sandboxes.create(request, { wait: false }));
	}

	/** A fork, running, with the run's labels and its own time limit: a fork takes neither from its request. */
	async fork(source: Box, role: string): Promise<Box> {
		const { name, labels } = this.#next(role);
		this.options.log(`forking ${name} (${role}) from ${source.name}`);
		const limit = (sandbox: LiveSandbox) => calling(`the time limit of ${name}`, () => sandbox.setTimeout({ timeoutSeconds: this.options.ttlSeconds, idleTtlSeconds: 0 }), this.options.timing.callMs, this.options.signal);
		// At once, so that a run that dies here leaves no fork with a vendor's day to live. Archil may refuse it before the
		// fork is up, so it is set again then, and there a refusal counts.
		const box = await this.#settle(name, "the fork", () => source.sandbox.fork({ name, labels, wait: false }), (sandbox) => limit(sandbox).catch(() => {}));
		await limit(box.sandbox);
		return box;
	}

	/** The call's sandbox once it runs. A name leaves the cap's count when its call was refused or its sandbox failed; one
	 *  that never came up, or whose call got no answer, keeps it, since it may still run. */
	async #settle(name: string, what: string, call: () => Promise<LiveSandbox>, early?: (sandbox: LiveSandbox) => Promise<unknown>): Promise<Box> {
		const making = this.#one(name, what, call);
		this.#making.add(making);
		let sandbox: LiveSandbox;
		try {
			sandbox = await making;
		} catch (error) {
			if (!(error instanceof Unsettled)) this.running.delete(name);
			throw error;
		} finally {
			this.#making.delete(making);
		}
		const box = new Box(this, sandbox);
		await early?.(sandbox);
		await box.until("running").catch((error: unknown) => {
			if (INACTIVE.has(box.sandbox.status)) this.running.delete(name);
			throw error;
		});
		return box;
	}

	/**
	 * One create or fork, sent once. The SDK sends neither again after a lost answer, and a second one would be refused by
	 * name or make a second sandbox: so a call with no clear answer is settled by looking for its name.
	 */
	async #one(name: string, what: string, call: () => Promise<LiveSandbox>): Promise<LiveSandbox> {
		const { timing } = this.options;
		try {
			return await bounded(call(), timing.callMs, `${what} of ${name}`);
		} catch (error) {
			if (!unknownResult(error)) throw new CallFailed(`${what} of ${name}`, error);
			const words = wordsOf(error);
			this.options.log(`${what} of ${name} got no clear answer (${words}): looking for it by name`);
			const end = performance.now() + timing.lookupMs;
			let found: LiveSandbox | undefined;
			do {
				found = (await this.#mine().catch(() => [])).find((sandbox) => sandbox.name === name);
				if (found === undefined) await sleepFor(timing.pollMs);
			} while (found === undefined && performance.now() < end);
			this.lost.push({ name, what, words, found: found !== undefined });
			if (found === undefined) throw new Unsettled(`${what} of ${name} got no clear answer (${words}), and nothing of that name is there`, { cause: error });
			return found;
		}
	}

	#mine(): Promise<LiveSandbox[]> {
		return listRun(this.options.client, this.options.run, this.options.timing.callMs, this.options.check);
	}

	/** Ends the check's making, waits for what was still being made, then deletes all of it. Never throws. */
	async cleanUp(): Promise<SweepResult> {
		this.#closed = true;
		await Promise.allSettled([...this.#making]);
		return sweepRun({ ...this.options, remove: true });
	}
}

/** The run's own sandboxes: both its name prefix and its label, or it is not ours. */
export async function listRun(client: LiveClient, run: string, callMs: number, check?: string): Promise<LiveSandbox[]> {
	const prefix = `${namePrefix(run)}${check === undefined ? "" : `${check}-`}`;
	const listed = await calling("the listing", () => client.sandboxes.list({ namePrefix: prefix }), callMs);
	return listed.filter((sandbox) => sandbox.name.startsWith(prefix) && sandbox.labels[LIVE_LABEL] === run && sandbox.status !== "deleted");
}

/** How many of the run may be up now, and billing for it: the cap counts them, whichever check made them. */
export const upNow = async (client: LiveClient, run: string, callMs: number): Promise<number> => (await listRun(client, run, callMs)).filter(({ status }) => status !== "paused" && !INACTIVE.has(status)).length;

export interface SweepResult {
	found: number;
	deleted: number;
	/** What is still there, or could not be read: names and why. Empty when all of it is gone. */
	left: string[];
}

export interface SweepOptions {
	client: LiveClient;
	run: string;
	/** Only this check's, when given. */
	check?: string;
	timing: Timing;
	log(line: string): void;
	/** false lists them and deletes none. */
	remove: boolean;
}

/**
 * Finds what is left of a run and deletes it, forks before what they were forked from: Archil refuses a delete while a
 * fork is there, so a refused one is tried again in the next round, until none is left or cleanMs has passed.
 */
export async function sweepRun({ client, run, check, timing, log, remove }: SweepOptions): Promise<SweepResult> {
	const seen = new Set<string>();
	const why = new Map<string, string>();
	const end = performance.now() + timing.cleanMs;
	let left: LiveSandbox[] = [];
	for (;;) {
		try {
			left = await listRun(client, run, timing.callMs, check);
		} catch (error) {
			if (performance.now() > end) return { found: seen.size, deleted: 0, left: [wordsOf(error)] };
			await sleepFor(timing.pollMs);
			continue;
		}
		for (const { name } of left) seen.add(name);
		if (!remove) return { found: seen.size, deleted: 0, left: left.map(({ name, status }) => `${name} (${status})`) };
		if (left.length === 0 || performance.now() > end) break;
		// One that is on its way out is still there, and still named, until Archil lists it no more.
		await Promise.all(left.filter(({ status }) => !GONE.has(status)).map(async (sandbox) => {
			try {
				await removeOne(sandbox, timing);
				why.delete(sandbox.name);
			} catch (error) {
				why.set(sandbox.name, wordsOf(error));
			}
		}));
		await sleepFor(timing.pollMs);
	}
	if (seen.size > 0) log(`clean-up: ${seen.size - left.length} of ${seen.size} deleted`);
	return { found: seen.size, deleted: seen.size - left.length, left: left.map(({ name, status }) => `${name} (${status}${why.has(name) ? `: ${why.get(name)}` : ""})`) };
}

async function removeOne(sandbox: LiveSandbox, timing: Timing): Promise<void> {
	try {
		if (!INACTIVE.has(sandbox.status)) await calling("the stop", () => sandbox.stop(), timing.callMs);
		await calling("the delete", () => sandbox.delete(), timing.callMs);
	} catch (error) {
		if (statusOf(error) !== 404) throw error;
	}
}
