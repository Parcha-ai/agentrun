// The client end of a daemon connection, over any readable and writable byte stream.
import type { Readable, Writable } from "node:stream";
import {
	CANCEL_METHOD,
	type ComputerClient,
	type DaemonErrorKind,
	type DaemonMethod,
	type DaemonMethods,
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
import { type ComputerError, type ComputerErrorCode, fail, ok, type Result } from "./result.js";

export interface DaemonStream {
	readable: Readable;
	writable: Writable;
}

/**
 * A call's options. `signal` stops the caller's wait. `sync: "background"`, for a client that makes a folder durable after
 * each call that may change it (mount-archil.ts syncingClient), answers the call once the daemon does: the sync it would
 * have waited for is started and goes on, shared, as do the ones a process.read that brought output starts. For a caller
 * whose calls only carry a program's input and output (a bridge to a process's stdio): what that program does to the
 * folder is done when its answer comes, not when its input lands. Any other client ignores it.
 */
export interface CallOptions {
	signal?: AbortSignal;
	sync?: "background";
}

type ReplyError = { code?: unknown; message?: unknown; data?: { kind?: unknown } };

/**
 * How long past a call's own timeoutMs (exec.run's, process.wait's) the daemon has to answer it. The daemon answers by
 * that bound itself, so a call still unanswered after this has a transport that hangs: it ends here as timeout, never
 * at whatever ends the transport much later.
 */
export const ANSWER_SLACK_MS = 5_000;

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
 * $/cancelRequest and returns `aborted` at once; the daemon still ends what the call started. A call whose params carry
 * a timeoutMs and that has no answer ANSWER_SLACK_MS past it sends the same cancel and returns `timeout`. When the
 * stream ends, every pending and later call fails with `gone`. A line that is not a reply to a pending call is dropped.
 */
export class DaemonClient implements ComputerClient {
	readonly #writable: Writable;
	readonly #readable: Readable;
	readonly #pending = new Map<number, (result: Result<unknown>) => void>();
	#nextId = 1;
	#chunks: Buffer[] = [];
	#buffered = 0;
	#gone: ComputerError | undefined;
	#corked = false;

	constructor({ readable, writable }: DaemonStream) {
		this.#readable = readable;
		this.#writable = writable;
		readable.on("data", (chunk: Buffer | string) => this.#read(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
		readable.on("end", () => this.#end("the daemon's stream ended"));
		readable.on("close", () => this.#end("the daemon's stream closed"));
		readable.on("error", (error) => this.#end(`the daemon's stream failed: ${error.message}`));
		writable.on("error", (error) => this.#end(`the daemon's stream failed: ${error.message}`));
	}

	async call<M extends DaemonMethod>(
		method: M,
		params: DaemonMethods[M]["params"],
		options: CallOptions = {},
	): Promise<Result<DaemonMethods[M]["result"]>> {
		const { signal } = options;
		if (this.#gone) return { ok: false, error: this.#gone };
		if (signal?.aborted) return fail("aborted", `${method} was aborted before it was sent`);
		const id = this.#nextId++;
		const line = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
		if (Buffer.byteLength(line) - 1 > MAX_LINE_BYTES) return fail("limit", `the ${method} request is over the 1 MiB line limit`);
		const bound = boundOf(params);
		return new Promise((resolve) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const giveUp = (result: Result<never>) => {
				if (!this.#pending.delete(id)) return;
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				this.#write({ jsonrpc: "2.0", method: CANCEL_METHOD, params: { id } });
				resolve(result);
			};
			const onAbort = () => giveUp(fail("aborted", `${method} was aborted`));
			this.#pending.set(id, (result) => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				resolve(result as Result<DaemonMethods[M]["result"]>);
			});
			signal?.addEventListener("abort", onAbort, { once: true });
			if (bound !== undefined) {
				const s = (ms: number) => `${ms / 1000} s`;
				timer = setTimeout(() => {
					const timedOut = fail("timeout", `${method} had no answer within ${s(bound.ms)} (its own timeout of ${s(bound.own)}, and ${s(ANSWER_SLACK_MS)} for the answer to come)`);
					if (!timedOut.ok) UNANSWERED.add(timedOut.error);
					giveUp(timedOut);
				}, bound.ms);
				// The stream holds the process while a call waits on it; the bound alone never does.
				timer.unref?.();
			}
			this.#send(line);
		});
	}

	/** Ends the connection: pending and later calls fail with `gone`. */
	close(): void {
		this.#end("the connection was closed");
		this.#writable.end();
		this.#readable.destroy();
	}

	#write(message: unknown): void {
		if (!this.#gone && this.#writable.writable) this.#send(`${JSON.stringify(message)}\n`);
	}

	/**
	 * Writes `line`, with every other line written in the same turn of the event loop: the turn's first write corks the
	 * stream and the turn's end uncorks it, so the requests a caller makes at once (a command's reads and its wait) reach
	 * the stream in one write. Over a transport whose each write is a round trip (E2B's sendStdin is an HTTP request to
	 * envd) that is one round trip, not one for the first and another for the rest.
	 */
	#send(line: string): void {
		if (!this.#corked) {
			this.#corked = true;
			this.#writable.cork();
			setImmediate(() => {
				this.#corked = false;
				this.#writable.uncork();
			});
		}
		this.#writable.write(line);
	}

	#read(chunk: Buffer): void {
		let start = 0;
		let at: number;
		while (!this.#gone && (at = chunk.indexOf(0x0a, start)) >= 0) {
			const piece = chunk.subarray(start, at);
			start = at + 1;
			if (this.#buffered + piece.length > MAX_LINE_BYTES) return this.#overflow();
			const line = this.#chunks.length === 0 ? piece : Buffer.concat([...this.#chunks, piece]);
			this.#chunks = [];
			this.#buffered = 0;
			this.#line(line.toString("utf8"));
		}
		if (this.#gone || start === chunk.length) return;
		this.#buffered += chunk.length - start;
		if (this.#buffered > MAX_LINE_BYTES) return this.#overflow();
		this.#chunks.push(chunk.subarray(start));
	}

	#overflow(): void {
		this.#chunks = [];
		this.#buffered = 0;
		this.#end("the daemon sent a line over the 1 MiB limit");
		this.#readable.destroy();
	}

	#line(text: string): void {
		let message: { id?: unknown; result?: unknown; error?: ReplyError | null };
		try {
			message = JSON.parse(text);
		} catch {
			return;
		}
		if (typeof message?.id !== "number") return;
		const settle = this.#pending.get(message.id);
		if (settle === undefined) return;
		this.#pending.delete(message.id);
		settle(message.error != null ? { ok: false, error: fromReply(message.error) } : ok(message.result));
	}

	#end(why: string): void {
		if (this.#gone) return;
		const gone: ComputerError = { code: "gone", message: why };
		this.#gone = gone;
		const pending = [...this.#pending.values()];
		this.#pending.clear();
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
