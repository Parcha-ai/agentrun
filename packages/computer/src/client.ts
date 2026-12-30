// The client end of a daemon connection, over any readable and writable byte stream.
import type { Readable, Writable } from "node:stream";
import {
	CANCEL_METHOD,
	type ComputerClient,
	type DaemonErrorKind,
	type DaemonMethod,
	type DaemonMethods,
	type HolderMethods,
	type HolderTakeResult,
	JSONRPC_CODES,
	MAX_LINE_BYTES,
	type UiActParams,
	type UiActResult,
	type UiExpect,
	type UiNode,
	type UiObserveParams,
	type UiObserveResult,
	type UiRole,
	type UiStep,
	type UiTarget,
} from "./protocol.js";
import { broughtUnasked, type ComputerError, type ComputerErrorCode, fail, ok, type Result, type UnaskedSent } from "./result.js";

export interface DaemonStream {
	readable: Readable;
	writable: Writable;
}

export interface CallOptions {
	signal?: AbortSignal;
	/**
	 * Told the daemon's own answer to a call this client gave up (its `signal`, or its time). The daemon answers a cancelled
	 * exec.run once the program and everything it started have ended, so this is where that is seen. Never told of a call
	 * answered in its time, nor where no answer comes (the connection ended, a computer with no daemon).
	 */
	late?: (answer: Result<unknown>) => void;
}

type ReplyError = { code?: unknown; message?: unknown; data?: { kind?: unknown } };

/**
 * How long past a call's own timeoutMs (exec.run's, process.wait's) the daemon has to answer it. The daemon answers by
 * that bound itself, so a call still unanswered after this has a transport that hangs: it ends here as timeout, never
 * at whatever ends the transport much later.
 */
export const ANSWER_SLACK_MS = 5_000;

/**
 * How many lines, and how many bytes of them, a connection may bring that answer no call: an empty line, one that is not
 * JSON, one with no id or an id never asked for, a second answer to one call. Past either the connection ends. A driver
 * sends none by itself; the late answer to a call this client gave up is not one of them.
 */
export const UNASKED_LINES = 1_000;
export const UNASKED_BYTES = 4 * 1024 * 1024;
/** How many of a computer's connections may end so before no more are taken: one, and the one made again after it. The
 *  lines of all its connections, those that ended by themselves too, may come to that many times either limit. */
export const UNASKED_LAST = 2;
/** Why a connection past either limit ended. */
export const UNASKED_WORDS = "the computer sent lines nobody asked for, so its connection was ended";

const EMPTY = Buffer.alloc(0);

/** What one computer's connections brought that nobody asked for, as the errors that ended them say it. */
export class UnaskedRecord {
	/** The connections counted. Held weakly: totals are all that is kept of one that ended. */
	readonly #counted = new WeakSet<object>();
	#cut = 0;
	#lines = 0;
	#bytes = 0;

	/** What `error` says of the connection `on`, which counts once, however many of its calls say so. */
	note(on: object, error: ComputerError): void {
		if (broughtUnasked(error)) this.#count(on, error.unaskedSent, error.unasked);
	}

	/** What the connection `on` had brought when it was left while still up (ComputerClient.brought). */
	left(on: object, sent: UnaskedSent | undefined): void {
		if (sent !== undefined) this.#count(on, sent);
	}

	#count(on: object, sent: UnaskedSent | undefined, cut = false): void {
		if (this.#counted.has(on)) return;
		this.#counted.add(on);
		if (cut) this.#cut += 1;
		this.#lines += sent?.lines ?? 0;
		this.#bytes += sent?.bytes ?? 0;
	}

	/** Whether no more of the computer's connections are to be taken (UNASKED_LAST). */
	get over(): boolean {
		return this.#cut >= UNASKED_LAST || this.#lines > UNASKED_LAST * UNASKED_LINES || this.#bytes > UNASKED_LAST * UNASKED_BYTES;
	}
}

/** What a connect's tries brought between them, for one that tries again while no daemon listens: each try's failure is
 *  answered with the whole sum, and past what one connection may bring there is no further try. */
export class UnaskedTries {
	#lines = 0;
	#bytes = 0;

	/** `tried`, a failure of it saying what every try so far brought. */
	add<T extends Result<unknown>>(tried: T): T {
		if (tried.ok) return tried;
		this.#lines += tried.error.unaskedSent?.lines ?? 0;
		this.#bytes += tried.error.unaskedSent?.bytes ?? 0;
		return this.#lines === 0 ? tried : { ...tried, error: { ...tried.error, unaskedSent: { lines: this.#lines, bytes: this.#bytes } } };
	}

	get over(): boolean {
		return this.#lines > UNASKED_LINES || this.#bytes > UNASKED_BYTES;
	}
}

/** The timeout errors a client gave itself, a call's bound passed with no answer: never one the daemon answered. */
const UNANSWERED = new WeakSet<ComputerError>();

/** Whether `error` is a timeout this client gave a call whose bound passed with no answer over the transport. */
export function unanswered(error: ComputerError): boolean {
	return UNANSWERED.has(error);
}

/** The bound of a call whose params carry their own timeoutMs, or undefined for a call with none. */
function boundOf(params: unknown): { ms: number; own: number } | undefined {
	const own = (params as { timeoutMs?: unknown } | null)?.timeoutMs;
	return typeof own === "number" && Number.isFinite(own) && own >= 0 ? { ms: own + ANSWER_SLACK_MS, own } : undefined;
}

const KINDS: ReadonlySet<string> = new Set<DaemonErrorKind>([
	"not_found",
	"invalid",
	"timeout",
	"aborted",
	"denied",
	"limit",
	"unsupported",
	"exists",
	"not_dir",
	"is_dir",
	"stale",
	"refused",
]);

/** A daemon's error reply as a ComputerError: its kind when it names one, else what its JSON-RPC code means. */
function fromReply(error: ReplyError): ComputerError {
	const message = typeof error.message === "string" ? error.message : "the daemon answered with an error";
	const kind = error.data?.kind;
	if (typeof kind === "string" && KINDS.has(kind)) return { code: kind as ComputerErrorCode, message };
	if (error.code === JSONRPC_CODES.methodNotFound) return { code: "unsupported", message };
	if (error.code === JSONRPC_CODES.requestCancelled) return { code: "aborted", message };
	return { code: "invalid", message };
}

/**
 * Calls a daemon's methods. Each call gets its own id; replies may come in any order. An aborted call sends
 * $/cancelRequest and returns `aborted` at once; the daemon still ends what the call started, and answers then
 * (CallOptions.late). A call whose params carry
 * a timeoutMs and that has no answer ANSWER_SLACK_MS past it sends the same cancel and returns `timeout`. When the
 * stream ends, every pending and later call fails with `gone`; a later one says it was never sent (goneReason
 * not_connected). A line that is not a reply to a pending call is dropped, and a stream that brings more of them than
 * UNASKED_LINES or UNASKED_BYTES, or a line over MAX_LINE_BYTES, ends.
 */
export class DaemonClient implements ComputerClient {
	readonly #writable: Writable;
	readonly #readable: Readable;
	readonly #pending = new Map<number, (result: Result<unknown>) => void>();
	/** The calls this client gave up whose answer has not come: it may still, once each, for who asked to be told of it. */
	readonly #late = new Map<number, CallOptions["late"]>();
	#unaskedLines = 0;
	#unaskedBytes = 0;
	#nextId = 1;
	/** The line still coming: its first #buffered bytes. Grown by doubling, so a line sent byte by byte takes no more. */
	#partial: Buffer = EMPTY;
	#buffered = 0;
	#gone: ComputerError | undefined;
	#heard = 0;

	constructor({ readable, writable }: DaemonStream) {
		this.#readable = readable;
		this.#writable = writable;
		readable.on("data", (chunk: Buffer | string) => this.#read(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
		readable.on("end", () => this.#end("the daemon's stream ended"));
		readable.on("close", () => this.#end("the daemon's stream closed"));
		readable.on("error", (error) => this.#end(`the daemon's stream failed: ${error.message}`));
		writable.on("error", (error) => this.#end(`the daemon's stream failed: ${error.message}`));
	}

	call<M extends DaemonMethod>(
		method: M,
		params: DaemonMethods[M]["params"],
		options: CallOptions = {},
	): Promise<Result<DaemonMethods[M]["result"]>> {
		return this.#call(method, params, options);
	}

	/**
	 * Takes the computer for this connection's caller, numbered `holder` (HolderMethods): once it answers ok, no call or
	 * program of a lower number is left. `refused`: a later holder has it, and this connection is of no more use.
	 * `unsupported`: the computer's daemon is older than holders, so nothing was ended. `timeout`: something of an earlier
	 * holder has not ended yet, and this connection's calls are denied until the same number is taken again and succeeds.
	 */
	takeHolder(holder: number, options: CallOptions = {}): Promise<Result<HolderTakeResult>> {
		return this.#call("holder.take", { holder }, options);
	}

	async #call<R>(method: DaemonMethod | keyof HolderMethods, params: unknown, options: CallOptions): Promise<Result<R>> {
		const { signal, late } = options;
		if (this.#gone) return { ok: false, error: { ...this.#gone, goneReason: "not_connected" } };
		if (signal?.aborted) return fail("aborted", `${method} was aborted before it was sent`);
		const id = this.#nextId++;
		const line = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
		if (Buffer.byteLength(line) - 1 > MAX_LINE_BYTES) return fail("limit", `the ${method} request is over the 1 MiB line limit`);
		// A Wasm call can include timed effects and playback. Its wire format carries no timeout.
		const bound = method === "wasm.run" ? { ms: 30_000, own: undefined } : boundOf(params);
		return new Promise((resolve) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const giveUp = (result: Result<never>) => {
				if (!this.#pending.delete(id)) return;
				this.#late.set(id, late);
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				this.#write({ jsonrpc: "2.0", method: CANCEL_METHOD, params: { id } });
				resolve(result);
			};
			const onAbort = () => giveUp(fail("aborted", `${method} was aborted`));
			this.#pending.set(id, (result) => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				resolve(result as Result<R>);
			});
			signal?.addEventListener("abort", onAbort, { once: true });
			if (bound !== undefined) {
				const s = (ms: number) => `${ms / 1000} s`;
				timer = setTimeout(() => {
					const detail = bound.own === undefined ? "" : ` (its own timeout of ${s(bound.own)}, and ${s(ANSWER_SLACK_MS)} for the answer to come)`;
					const timedOut = fail("timeout", `${method} had no answer within ${s(bound.ms)}${detail}`);
					if (!timedOut.ok) UNANSWERED.add(timedOut.error);
					giveUp(timedOut);
				}, bound.ms);
				// The stream holds the process while a call waits on it; the bound alone never does.
				timer.unref?.();
			}
			this.#writable.write(line);
		});
	}

	/** How many calls wait for an answer. */
	get waiting(): number {
		return this.#pending.size;
	}

	/** How many pieces have come from the daemon: one more says that it still answers. */
	get heard(): number {
		return this.#heard;
	}

	/** Whether this client ended the connection over lines nobody asked for. */
	get unasked(): boolean {
		return this.#gone?.unasked === true;
	}

	/** What ended the connection; undefined while it is up. */
	get ended(): ComputerError | undefined {
		return this.#gone;
	}

	brought(): UnaskedSent | undefined {
		if (this.#gone) return this.#gone.unaskedSent;
		return this.#unaskedLines > 0 ? { lines: this.#unaskedLines, bytes: this.#unaskedBytes + this.#buffered } : undefined;
	}

	/** Ends the connection: pending and later calls fail with `gone`. */
	close(): void {
		this.#end("the connection was closed");
		this.#writable.end();
		this.#readable.destroy();
	}

	#write(message: unknown): void {
		if (!this.#gone && this.#writable.writable) this.#writable.write(`${JSON.stringify(message)}\n`);
	}

	#read(chunk: Buffer): void {
		this.#heard += 1;
		let start = 0;
		let at: number;
		while (!this.#gone && (at = chunk.indexOf(0x0a, start)) >= 0) {
			const piece = chunk.subarray(start, at);
			start = at + 1;
			if (this.#buffered + piece.length > MAX_LINE_BYTES) return this.#overflow();
			let line = piece;
			if (this.#buffered > 0) {
				this.#keep(piece);
				line = this.#partial.subarray(0, this.#buffered);
				this.#partial = EMPTY;
				this.#buffered = 0;
			}
			if (!this.#line(line)) this.#unasked(line.length);
		}
		if (this.#gone || start === chunk.length) return;
		if (this.#buffered + chunk.length - start > MAX_LINE_BYTES) return this.#overflow();
		this.#keep(chunk.subarray(start));
	}

	#keep(piece: Buffer): void {
		const length = this.#buffered + piece.length;
		if (length > this.#partial.length) {
			const grown = Buffer.allocUnsafe(Math.max(length, Math.min(2 * this.#partial.length, MAX_LINE_BYTES)));
			this.#partial.copy(grown, 0, 0, this.#buffered);
			this.#partial = grown;
		}
		piece.copy(this.#partial, this.#buffered);
		this.#buffered = length;
	}

	#overflow(): void {
		this.#cut("the daemon sent a line over the 1 MiB limit", true);
	}

	/** One more line that answers no call, of `bytes`: too many of them end the connection. */
	#unasked(bytes: number): void {
		this.#unaskedLines += 1;
		this.#unaskedBytes += bytes;
		if (this.#unaskedLines > UNASKED_LINES || this.#unaskedBytes > UNASKED_BYTES) this.#cut(UNASKED_WORDS, true);
	}

	#cut(why: string, unasked = false): void {
		this.#end(why, unasked);
		this.#readable.destroy();
	}

	/** Whether `line` answers a call: one that waits, or one given up that has had no answer yet. */
	#line(line: Buffer): boolean {
		if (line.length === 0) return false;
		let message: { id?: unknown; result?: unknown; error?: ReplyError | null };
		try {
			message = JSON.parse(line.toString("utf8"));
		} catch {
			return false;
		}
		if (typeof message?.id !== "number") return false;
		const settle = this.#pending.get(message.id);
		const answer: Result<unknown> = message.error != null ? { ok: false, error: fromReply(message.error) } : ok(message.result);
		if (settle === undefined) {
			const late = this.#late.get(message.id);
			if (!this.#late.delete(message.id)) return false;
			late?.(answer);
			return true;
		}
		this.#pending.delete(message.id);
		settle(answer);
		return true;
	}

	#end(why: string, unasked = false): void {
		if (this.#gone) return;
		// The line it had not finished counts by its bytes, on a connection that brought such lines.
		const brought = this.brought();
		const sent = brought === undefined ? {} : { unaskedSent: brought };
		this.#partial = EMPTY;
		this.#buffered = 0;
		const gone: ComputerError = { code: "gone", message: why, ...(unasked ? { unasked: true as const } : {}), ...sent };
		this.#gone = gone;
		const pending = [...this.#pending.values()];
		this.#pending.clear();
		this.#late.clear();
		for (const settle of pending) settle({ ok: false, error: gone });
	}
}

/** What findNodes matches: every field given must hold. text is in the node's name or value. */
export interface UiQuery {
	role?: UiRole;
	text?: string;
	id?: string;
}

/** The nodes of an observation that match the query, in the observation's order. */
export function findNodes(seen: Pick<UiObserveResult, "nodes">, { role, text, id }: UiQuery): UiNode[] {
	return seen.nodes.filter(
		(node) => (role === undefined || node.role === role) && (id === undefined || node.id === id) && (text === undefined || (node.name?.includes(text) ?? false) || (node.value?.includes(text) ?? false)),
	);
}

/** The refused step of an act, with its index, or undefined when every step ran. A refused step is always the last. */
export function refusedStep(result: Pick<UiActResult, "steps">): { index: number; kind: DaemonErrorKind; message: string } | undefined {
	const index = result.steps.length - 1;
	const last = result.steps[index];
	return last !== undefined && "error" in last ? { index, ...last.error } : undefined;
}

export interface UiActOptions extends CallOptions {
	expect?: UiExpect;
	foreground?: boolean;
	/** The state the steps' points were read from; default the last state this session saw. */
	state?: string;
}

/**
 * The ui group on one target, over any connection: observe and act with their types, and the last state each answered,
 * so an act at a point carries the state the point was read from without the caller threading it.
 */
export class UiSession {
	readonly #client: ComputerClient;
	readonly #target: UiTarget | undefined;
	#state: string | undefined;

	constructor(client: ComputerClient, target?: UiTarget) {
		this.#client = client;
		this.#target = target;
	}

	/** The last state an observe or an act answered. */
	get state(): string | undefined {
		return this.#state;
	}

	async observe(params: Omit<UiObserveParams, "target"> = {}, options: CallOptions = {}): Promise<Result<UiObserveResult>> {
		const seen = await this.#client.call("ui.observe", { ...this.#withTarget(), ...params }, options);
		if (seen.ok) this.#state = seen.value.state;
		return seen;
	}

	async act(steps: UiStep[], { expect, foreground, state, signal }: UiActOptions = {}): Promise<Result<UiActResult>> {
		const atPoint = steps.some((step) => ("click" in step && Array.isArray(step.click)) || ("scroll" in step && Array.isArray(step.scroll)) || "drag" in step);
		const from = state ?? (atPoint ? this.#state : undefined);
		const params: UiActParams = {
			...this.#withTarget(),
			steps,
			...(from === undefined ? {} : { state: from }),
			...(expect === undefined ? {} : { expect }),
			...(foreground === undefined ? {} : { foreground }),
		};
		const done = await this.#client.call("ui.act", params, signal === undefined ? {} : { signal });
		if (done.ok) this.#state = done.value.state;
		return done;
	}

	#withTarget(): { target?: UiTarget } {
		return this.#target === undefined ? {} : { target: this.#target };
	}
}
