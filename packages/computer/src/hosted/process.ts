// The adapter's plumbing over a MachineHost: one bounded call, a process run to its end, a file put through exec when
// the vendor has no file API, the root channel an Archil mount runs through, and the stdio bridge that carries the
// daemon's wire over one exec'd process.
import { PassThrough, Writable } from "node:stream";
import { DaemonClient } from "../client.js";
import { type HostCall, HostError, type MachineHost, type MachineProcess } from "../host.js";
import type { ArchilRoot } from "../mount-archil.js";
import type { ComputerConnection } from "../provider.js";
import type { HelloResult } from "../protocol.js";
import { type ComputerErrorCode, failFor, ok, type Result, withBrought } from "../result.js";

/** The host's exec; a dial host has none, and a call of it throws unsupported, in words. */
export function execOf(host: MachineHost): NonNullable<MachineHost["exec"]> {
	return (
		host.exec?.bind(host) ??
		(() => {
			throw new HostError("unsupported", `${host.descriptor.label}'s machines have no exec: they dial this server (facts.connect "dial")`);
		})
	);
}

/** What a call's race adds to the bound it gives the vendor's own call, so the vendor's timeout, not the race, reports a slow call. */
export const CALL_SLACK_MS = 5_000;

export const seconds = (ms: number) => `${ms / 1000} s`;

/** An error in words, the vendor's name kept, cut to one line of 300 characters. */
export const words = (error: unknown) => {
	const name = (error as { name?: unknown } | null)?.name;
	const message = error instanceof Error ? error.message : String(error);
	return `${typeof name === "string" && name !== "Error" ? `${name}: ` : ""}${message}`.replace(/\s+/g, " ").slice(0, 300);
};

/** text with every secret in it written [redacted], the longest first; an empty or missing secret is skipped. */
export const redact = (text: string, secrets: readonly (string | undefined)[]) =>
	secrets
		.filter((secret): secret is string => !!secret)
		.sort((a, b) => b.length - a.length)
		.reduce((said, secret) => said.replaceAll(secret, "[redacted]"), text);

/** Each of items through `each`, at most `most` at once, the answers in the items' order. */
export async function eachAtMost<T, R>(items: readonly T[], most: number, each: (item: T) => Promise<R>): Promise<R[]> {
	const answers: R[] = new Array(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const at = next++;
			answers[at] = await each(items[at] as T);
		}
	};
	await Promise.all(Array.from({ length: Math.min(most, items.length) }, worker));
	return answers;
}

/** A pause that ends early when signal aborts; never rejects. */
export const pause = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((done) => {
		const timer = setTimeout(finish, ms);
		function finish() {
			clearTimeout(timer);
			signal?.removeEventListener("abort", finish);
			done();
		}
		if (signal?.aborted) finish();
		else signal?.addEventListener("abort", finish, { once: true });
	});

/**
 * What reading answers, or undefined once a signal aborts first: a caller that stopped waiting never waits on a read.
 * Its listener goes when either settles, so a signal given to many waits holds none of them.
 */
export function untilAborted<T>(reading: Promise<T>, signals: readonly (AbortSignal | undefined)[]): Promise<T | undefined> {
	const given = signals.filter((signal): signal is AbortSignal => signal !== undefined);
	if (given.length === 0) return reading;
	const signal = AbortSignal.any(given);
	if (signal.aborted) return Promise.resolve(undefined);
	return new Promise((settle) => {
		const onAbort = () => settle(undefined);
		signal.addEventListener("abort", onAbort, { once: true });
		reading.then((value) => {
			signal.removeEventListener("abort", onAbort);
			settle(value);
		});
	});
}

/**
 * done() asked until it answers a value, pollMs apart: for an image build's waits (a build machine, a snapshot), all
 * held to one end (epoch ms). Past the end is a timeout, the caller's abort aborted, each a HostError in words; an
 * abort is read before each ask, so a cancelled caller is never answered a value it would act on.
 */
export async function until<T>(what: string, { end, pollMs, signal }: { end: number; pollMs: number; signal?: AbortSignal | undefined }, done: () => Promise<T | undefined>): Promise<T> {
	for (;;) {
		if (signal?.aborted) throw new HostError("aborted", `the wait for ${what} was aborted`);
		const value = await done();
		if (value !== undefined) return value;
		if (Date.now() > end) throw new HostError("timeout", `${what} was not ready by ${new Date(end).toISOString()}`);
		await pause(pollMs, signal);
	}
}

/** A signal that aborts with the caller's, or once ms pass. */
export const bounded = (ms: number, signal?: AbortSignal): AbortSignal => (signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms));

/** One deadline across a provider's entire lookup, including a wait on work shared with other callers. */
export async function readAvailability<T>(
	{ signal, deadline }: { signal?: AbortSignal; deadline: number },
	read: (signal: AbortSignal, ms: number) => Promise<T>,
): Promise<T> {
	signal?.throwIfAborted();
	const ms = Math.min(2 ** 31 - 1, Math.ceil(deadline - Date.now()));
	if (!(ms > 0)) throw new DOMException("Capacity check timed out", "TimeoutError");
	const stop = bounded(ms, signal);
	// Abort the fetch and also end this wait if the underlying operation ignores cancellation.
	const answer = await untilAborted(read(stop, ms).then(
		(value) => ({ value }),
		(error: unknown) => ({ error }),
	), [stop]);
	if (answer === undefined) throw stop.reason;
	if ("error" in answer) throw answer.error;
	return answer.value;
}

/**
 * A promise that rejects with an AbortError (the caller's signal aborted) or a TimeoutError (ms passed), and clear to
 * stop listening when the work finished first.
 */
export function boundOf(ms: number, signal: AbortSignal | undefined, what: string): { promise: Promise<never>; clear: () => void } {
	const bound = bounded(ms, signal);
	let onAbort: () => void = () => {};
	const promise = new Promise<never>((_, reject) => {
		onAbort = () => {
			const timedOut = !signal?.aborted;
			const error = new Error(timedOut ? `${what} did not answer within ${seconds(ms)}` : `${what} was aborted`);
			error.name = timedOut ? "TimeoutError" : "AbortError";
			reject(error);
		};
		if (bound.aborted) onAbort();
		else bound.addEventListener("abort", onAbort, { once: true });
	});
	promise.catch(() => {});
	return { promise, clear: () => bound.removeEventListener("abort", onAbort) };
}

/**
 * The code of an error a host threw: a HostError's own, AbortError and TimeoutError by name, else the host's errorCode,
 * else "vendor".
 */
export function codeOfError(host: Pick<MachineHost, "errorCode">, error: unknown): ComputerErrorCode {
	if (error instanceof HostError) return error.code;
	const name = (error as { name?: unknown } | null)?.name;
	if (name === "AbortError") return "aborted";
	if (name === "TimeoutError") return "timeout";
	return host.errorCode?.(error) ?? "vendor";
}

/** A Result's value, or a HostError in its words and with the status the vendor answered: for a host whose own client
 *  answers Results (hosted/rest.ts). */
export function orThrow<T>(result: Result<T>): T {
	if (result.ok) return result.value;
	throw new HostError(result.error.code, result.error.message, result.error.status, result.error.rateLimited);
}

/** The HTTP status a host's thrown error says its vendor answered with: a HostError's own, else an SDK error's integer
 *  `status`, `statusCode` or `response.status` (100 to 599). Undefined where none is said: words are never read. */
export function statusOfError(error: unknown): number | undefined {
	if (error instanceof HostError) return error.status;
	if (typeof error !== "object" || error === null) return undefined;
	const { status, statusCode, response } = error as { status?: unknown; statusCode?: unknown; response?: unknown };
	const answered = typeof response === "object" && response !== null ? (response as { status?: unknown }).status : undefined;
	for (const value of [status, statusCode, answered]) if (typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599) return value;
	return undefined;
}

/** `failed`, a failure built from what a host threw, with the status that error carries (statusOfError) where it has one,
 *  and a HostError's rate limit (ComputerError.rateLimited). */
export function withStatusOf<T>(failed: Result<T>, error: unknown): Result<T> {
	const status = statusOfError(error);
	const rateLimited = error instanceof HostError && error.rateLimited === true;
	const noImage = error instanceof HostError && error.noImage === true;
	if (failed.ok || (status === undefined && !rateLimited && !noImage)) return failed;
	return { ok: false, error: { ...failed.error, ...(status === undefined ? {} : { status }), ...(rateLimited ? { rateLimited: true as const } : {}), ...(noImage ? { noImage: true as const } : {}) } };
}

/** A host call's thrown error as its failure: its code (codeOfError), its words, and the status it carries. */
function thrownFailure(host: Pick<MachineHost, "descriptor" | "errorCode">, error: unknown, what: string): Result<never> {
	return withStatusOf(failFor(host.descriptor.id)(codeOfError(host, error), `${what} failed: ${words(error)}`), error);
}

/**
 * Settles with the promise's value, or a timeout or abort in words once ms pass or signal aborts. A host call that
 * throws is read through codeOfError.
 */
export function race<T>(host: Pick<MachineHost, "descriptor" | "errorCode">, promise: Promise<T>, what: string, ms: number, signal?: AbortSignal): Promise<Result<T>> {
	const fail = failFor(host.descriptor.id);
	if (signal?.aborted) {
		promise.catch(() => {});
		return Promise.resolve(fail("aborted", `${what} was aborted`));
	}
	return new Promise((settle) => {
		const timer = setTimeout(() => done(fail("timeout", `${what} did not answer within ${seconds(ms)}`)), ms);
		const onAbort = () => done(fail("aborted", `${what} was aborted`));
		signal?.addEventListener("abort", onAbort, { once: true });
		let settled = false;
		function done(result: Result<T>) {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			settle(result);
		}
		promise.then(
			(value) => done(ok(value)),
			(error: unknown) => done(signal?.aborted ? fail("aborted", `${what} was aborted`) : thrownFailure(host, error, what)),
		);
	});
}

/**
 * One host call, bounded: ctx.timeoutMs is the vendor's own bound, and the race gives it CALL_SLACK_MS more. A call
 * that throws at once is an error like one that rejects. A call given up on (timeout or abort), by the race or by the
 * host's own client (a HostError timeout), hands onLate what it answers: its value, or its failure, once it settles.
 */
export async function hostCall<T>(
	host: Pick<MachineHost, "descriptor" | "errorCode">,
	what: string,
	run: (ctx: HostCall) => Promise<T>,
	ms: number,
	signal?: AbortSignal,
	onLate?: (late: Result<T>) => unknown,
): Promise<Result<T>> {
	const fail = failFor(host.descriptor.id);
	if (signal?.aborted) return fail("aborted", `${what} was aborted before it was called`);
	let promise: Promise<T>;
	try {
		promise = Promise.resolve(run({ timeoutMs: ms, ...(signal ? { signal } : {}) }));
	} catch (error) {
		return thrownFailure(host, error, what);
	}
	const raced = await race(host, promise, what, ms + CALL_SLACK_MS, signal);
	if (!raced.ok && onLate && (raced.error.code === "timeout" || raced.error.code === "aborted")) {
		promise.then(
			(value) => onLate(ok(value)),
			(error: unknown) => onLate(thrownFailure(host, error, what)),
		);
	}
	return raced;
}

/** Reads every chunk of a stream into one buffer, at most `max` bytes kept (the last ones). */
async function drain(stream: AsyncIterable<Uint8Array>, max: number): Promise<Buffer> {
	let kept = Buffer.alloc(0);
	try {
		for await (const chunk of stream) {
			kept = Buffer.concat([kept, Buffer.from(chunk)]);
			if (kept.length > max) kept = kept.subarray(kept.length - max);
		}
	} catch {
		// A stream that ends in an error has given what it had.
	}
	return kept;
}

/** What one process run to its end printed: its exit code, and both streams (each cut to its last 64 KiB). */
export interface RunResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

export const OUTPUT_MAX = 64 * 1024;

/** text's last OUTPUT_MAX bytes, as drain keeps a stream's. */
function lastOf(text: string): string {
	const bytes = Buffer.from(text, "utf8");
	return bytes.length > OUTPUT_MAX ? bytes.subarray(bytes.length - OUTPUT_MAX).toString("utf8") : text;
}

/**
 * argv run in the machine as root through exec, stdin (when given: one write per piece, each whole UTF-8 text) written
 * and ended, waited for until it ends, within ms and the caller's signal; a process past them is killed, and the kill
 * waited for at most ms (and CALL_SLACK_MS). An exec that answers only after the bound or the caller's abort has started
 * a process no one waits for: it is killed once it is known, as the bridge's late start is. A non-zero exit is a result,
 * not an error. With no stdin, on a host with a one-shot run (MachineHost.run), one call of it instead, bounded the
 * same: the vendor ends the command at its bound.
 */
export async function runToExit(host: MachineHost, id: string, argv: readonly string[], { stdin, ms, signal, what }: { stdin?: Iterable<Uint8Array>; ms: number; signal?: AbortSignal; what: string }): Promise<Result<RunResult>> {
	const fail = failFor(host.descriptor.id);
	const once = host.run?.bind(host);
	if (stdin === undefined && once !== undefined) {
		const ran = await hostCall(host, what, (ctx) => once(id, argv, ctx), ms, signal);
		if (!ran.ok) return ran.error.code === "timeout" ? fail("timeout", `${what} did not end within ${seconds(ms)}`) : ran;
		return ok({ exitCode: ran.value.exitCode, stdout: lastOf(ran.value.stdout), stderr: lastOf(ran.value.stderr) });
	}
	const started = await hostCall(host, what, (ctx) => execOf(host)(id, argv, ctx), ms, signal, (late) => late.ok && late.value.kill());
	if (!started.ok) return started;
	const proc = started.value;
	const out = drain(proc.stdout, OUTPUT_MAX);
	const err = drain(proc.stderr, OUTPUT_MAX);
	const ran = (async (): Promise<RunResult> => {
		// With none to give, stdin ends at once, so the process reads end of file (one that ended already has no stdin). Not
		// awaited: a vendor's close that stalls (E2B's closeStdin is a request of its own) never holds up a command that
		// reads no input.
		if (stdin === undefined) Promise.resolve().then(() => proc.end()).catch(() => {});
		else {
			for (const piece of stdin) await proc.write(piece);
			await proc.end();
		}
		const exitCode = await proc.wait();
		return { exitCode, stdout: (await out).toString("utf8"), stderr: (await err).toString("utf8") };
	})();
	const result = await race(host, ran, what, ms + CALL_SLACK_MS, signal);
	if (!result.ok) {
		// Bounded, as the bridge's close is: a kill the vendor never answers (a remote call that stalls) must not hold
		// up the caller, which may be a create on its way to deleting the whole machine.
		const killing = Promise.resolve().then(() => proc.kill());
		const killed = await race(host, killing, `${what}'s kill`, Math.min(ms, CALL_SLACK_MS));
		const { code, message } = result.error;
		const reason = code === "timeout" ? `${what} did not end within ${seconds(ms)}` : message;
		if (proc.killConfirmed && (!killed.ok || !proc.killConfirmed())) return fail(code, `${reason}. The kill was not confirmed. The process may still be running.`);
		return code === "timeout" ? fail(code, reason) : result;
	}
	return result;
}

/**
 * One step of an image build: argv run to its end as runToExit runs it, and anything but exit 0 thrown, a HostError
 * (vendor) with the last of what it printed, so the build fails in the step's own words.
 */
export async function runChecked(host: MachineHost, id: string, argv: readonly string[], options: { ms: number; signal?: AbortSignal | undefined; what: string }): Promise<RunResult> {
	const { ms, signal, what } = options;
	const ran = orThrow(await runToExit(host, id, argv, { ms, ...(signal ? { signal } : {}), what }));
	if (ran.exitCode !== 0) throw new HostError("vendor", `${what} exited with ${ran.exitCode}: ${`${ran.stderr} ${ran.stdout}`.trim().slice(-300)}`);
	return ran;
}

/** A piece of the upload: 192 KiB, which base64 writes as 256 KiB of text, padded at the file's end alone. */
const UPLOAD_PIECE = 192 * 1024;

/** The bytes as base64 text, a piece at a time: no more of it in memory at once than one piece. */
function* base64Pieces(bytes: Uint8Array): Generator<Uint8Array> {
	for (let at = 0; at < bytes.length; at += UPLOAD_PIECE) {
		const piece = Buffer.from(bytes.buffer, bytes.byteOffset + at, Math.min(UPLOAD_PIECE, bytes.length - at));
		yield Buffer.from(piece.toString("base64"), "latin1");
	}
}

/**
 * The default upload, for a vendor with no file API: the bytes as base64 text through exec's stdin, in pieces, so a
 * vendor whose stdin takes one request at a time (E2B's sendStdin) is never handed a whole binary, and exec carries text
 * alone. root decodes it into the file (`base64 -d`, which coreutils and busybox both have). head reads the text's length
 * and no more, so the upload never waits for an end of stdin a vendor may not give (hosted/framed-exec.ts).
 */
export async function uploadThroughExec(host: MachineHost, id: string, path: string, bytes: Uint8Array, ms: number, signal?: AbortSignal): Promise<Result<void>> {
	const length = 4 * Math.ceil(bytes.length / 3);
	const ran = await runToExit(host, id, ["sh", "-c", 'umask 077 && head -c "$2" | base64 -d > "$1"', "sh", path, String(length)], {
		stdin: base64Pieces(bytes),
		ms,
		...(signal ? { signal } : {}),
		what: `the upload to ${path}`,
	});
	if (!ran.ok) return ran;
	return ran.value.exitCode === 0 ? ok(undefined) : failFor(host.descriptor.id)("vendor", `the upload to ${path} exited with ${ran.value.exitCode}: ${`${ran.value.stdout} ${ran.value.stderr}`.trim().slice(0, 300)}`);
}

/**
 * The root channel into a machine (for the shared Archil steps): argv as root through exec, stdin (one line, then
 * closed) when given. What it printed is both streams, stdout first; a non-zero exit is a result. An error never holds
 * what stdin was given.
 */
export function rootOf(host: MachineHost, id: string, name: string): ArchilRoot {
	return {
		run: async (argv, { stdin, timeoutMs, signal }) => {
			const ran = await runToExit(host, id, argv, { ...(stdin === undefined ? {} : { stdin: [new Uint8Array(Buffer.from(stdin, "utf8"))] }), ms: timeoutMs, ...(signal ? { signal } : {}), what: `root's ${argv[0] === undefined ? "command" : argv[0].split("/").pop()} in ${name}` });
			return ran.ok ? ok({ exitCode: ran.value.exitCode, output: `${ran.value.stdout}${ran.value.stderr}` }) : ran;
		},
	};
}

/**
 * A connection the bridge opened, with why it could not be: notListening when no daemon listens yet (try again). ended,
 * on a bridge's connection, settles when the bridge's stream ends, for any reason (its close, the vendor's end, or the
 * client's end of a stream it reads no further).
 */
export type Opened = Result<ComputerConnection> & { notListening?: true; ended?: Promise<void> };

/**
 * One connection to the daemon over a process the stdio command runs: its stdout is what the client reads, writes go to
 * its stdin in order, and close kills it. Hello is asked within helloMs; a bridge that ended before hello, with no
 * daemon to reach, is notListening. ended settles once its stdout has ended or failed. early: called with the client
 * once hello is sent, before its answer, so requests made there go with it (the writes waiting are sent in one write:
 * on Daytona one input call); their answers are the caller's to read, and fail gone where the bridge does. stderr:
 * given each piece of what the bridge writes there, as it comes (a bridge that carries ready says ready's words there).
 */
export async function openBridge(
	host: MachineHost,
	id: string,
	{ argv, name, version, requestMs, helloMs, signal, early, stderr: heard }: { argv: readonly string[]; name: string; version: string; requestMs: number; helloMs: number; signal?: AbortSignal; early?: (client: DaemonClient) => void; stderr?: (text: string) => void },
): Promise<Opened> {
	const fail = failFor(host.descriptor.id);
	// Never signalled, only raced: the bridge lives on after this call. It has no command timeout, so one the vendor
	// starts after this was given up on is killed as it lands.
	const started = await hostCall(host, `starting the daemon's stdio bridge in ${name}`, (ctx) => execOf(host)(id, argv, { timeoutMs: ctx.timeoutMs }), requestMs, signal, (late) => late.ok && late.value.kill());
	if (!started.ok) {
		const { code, message } = started.error;
		return code === "timeout" || code === "aborted" ? fail(code, `${message}; a bridge that starts after this is killed`) : started;
	}
	const proc = started.value;
	const readable = new PassThrough();
	let stderr = "";
	// The client ended the stream over lines nobody asked for: what still comes is read no further.
	let cut = false;
	const pumped = (async () => {
		try {
			for await (const chunk of proc.stdout) {
				if (cut) break;
				if (!readable.destroyed) readable.write(Buffer.from(chunk));
			}
		} catch {
			// The bridge's end, for any reason, ends what the client reads.
		}
		readable.end();
	})();
	void (async () => {
		try {
			for await (const chunk of proc.stderr) {
				const text = Buffer.from(chunk).toString("utf8");
				stderr = (stderr + text).slice(-4096);
				heard?.(text);
			}
		} catch {
			// Its words are what came before.
		}
	})();
	// The first write the bridge's stdin refused: the client reads only its words, so a vendor's rate limit there (a
	// HostError marked rateLimited) is kept here for hello's failure to say.
	let refused: unknown;
	const sent = (bytes: Uint8Array, done: (error?: Error | null) => void) =>
		proc.write(bytes).then(
			() => done(),
			(error: unknown) => {
				refused ??= error;
				done(error instanceof Error ? error : new Error(String(error)));
			},
		);
	const writable = new Writable({
		write(chunk: Buffer, _encoding, done) {
			void sent(new Uint8Array(chunk), done);
		},
		// The requests made while a write was out go as one, in order.
		writev(chunks, done) {
			void sent(new Uint8Array(Buffer.concat(chunks.map(({ chunk }) => chunk as Buffer))), done);
		},
	});
	const client = new DaemonClient({ readable, writable });
	const ended = Promise.race([pumped, new Promise<void>((done) => readable.once("close", () => {
		cut = client.unasked;
		done();
	}))]);
	let closed: Promise<void> | undefined;
	const close = () =>
		(closed ??= (async () => {
			client.close();
			await race(host, proc.kill(), "the stdio bridge's kill", requestMs).catch(() => {});
		})());
	const asked = client.call("hello", { client: `@parcha/agentrun-computer ${version}` }, { signal: bounded(helloMs, signal) });
	early?.(client);
	const hello = await asked;
	if (!hello.ok) {
		await close();
		if (signal?.aborted) return fail("aborted", `hello to the daemon in ${name} was aborted`);
		if (hello.error.code === "aborted") return fail("timeout", `the daemon in ${name} did not answer hello within ${seconds(helloMs)}`);
		// A write the vendor's rate limit refused past its waits: that limit, its status and flag kept, never a daemon not
		// listening yet (which would open another bridge, more calls under the same limit).
		if (refused instanceof HostError && refused.rateLimited === true) return withStatusOf(fail(refused.code, `hello to the daemon in ${name} could not be written: ${refused.message}`), refused);
		if (hello.error.code !== "gone" || hello.error.unasked) return hello;
		// Its stderr may come a moment after its stdout ended.
		await pause(20);
		return { ...withBrought(fail("vendor", `cannot reach the daemon in ${name}: ${stderr.trim() || hello.error.message}`), hello.error), notListening: true };
	}
	return { ...ok({ client, hello: hello.value as HelloResult, close }), ended };
}
