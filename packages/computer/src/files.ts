// Files in and out of a computer past one call's limit: whole files in chunks, and tar archives both ways.
import { readFromCopy } from "./hosted/copied-read.js";
import { type ComputerClient, MAX_CHUNK_BYTES, type TarPushEndResult } from "./protocol.js";
import { type ComputerError, fail, ok, type Result } from "./result.js";

export interface PulledTar {
	/**
	 * The archive's bytes, one tar.pull.read each time the loop asks, so nothing is read ahead of it. A pull that fails
	 * throws its error's message, with the error as the cause.
	 */
	chunks: AsyncIterable<Uint8Array>;
	/** How the pull ended: settled once the loop ends, is left, or the signal aborts. */
	done: Promise<Result<{ bytes: number }>>;
}

const STOPPED = Symbol("stopped");

const base64 = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");

/** Reads a whole file, MAX_CHUNK_BYTES per call. */
export async function readFile(client: ComputerClient, path: string, options: { signal?: AbortSignal } = {}): Promise<Result<Uint8Array>> {
	const parts: Buffer[] = [];
	let offset = 0;
	for (;;) {
		const read = await client.call("files.read", { path, offset, length: MAX_CHUNK_BYTES }, options);
		if (!read.ok) return read;
		const data = Buffer.from(read.value.data, "base64");
		parts.push(data);
		offset += data.length;
		if (read.value.eof || data.length === 0) return ok(Buffer.concat(parts));
	}
}

/**
 * Writes a whole file: the first call replaces it (with parents), the rest write at their offsets. A mode is set with
 * the last chunk; until then the file also has owner write, so a read-only mode does not refuse the chunks after the
 * first.
 */
export async function writeFile(
	client: ComputerClient,
	path: string,
	bytes: Uint8Array,
	options: { mode?: number; parents?: boolean; signal?: AbortSignal } = {},
): Promise<Result<{ size: number }>> {
	const { mode, parents, signal } = options;
	let offset = 0;
	let size = 0;
	do {
		const data = base64(bytes.subarray(offset, offset + MAX_CHUNK_BYTES));
		const last = offset + MAX_CHUNK_BYTES >= bytes.length;
		const firstMode = mode === undefined || last ? mode : mode | 0o200;
		const params = offset === 0 ? { path, data, mode: firstMode, parents } : { path, data, offset, mode: last ? mode : undefined };
		const wrote = await client.call("files.write", params, { signal });
		if (!wrote.ok) return wrote;
		size = wrote.value.size;
		offset += MAX_CHUNK_BYTES;
	} while (offset < bytes.length);
	return ok({ size });
}

/**
 * Extracts a tar archive into dir in the computer (made when missing), sent in chunks of MAX_CHUNK_BYTES, each after
 * the last one's reply. An entry outside dir is refused (`denied`) and ends the push; what was written before it stays.
 * A push that begins is always ended, aborted or not, so it never holds one of the connection's 8 pushes. The source is
 * the push's: unless it is read to its end, it is let go (its iterator's `return()`) however the push ends, so a pull
 * piped in is ended too.
 */
export async function pushTar(
	client: ComputerClient,
	dir: string,
	tar: Uint8Array | AsyncIterable<Uint8Array>,
	options: { signal?: AbortSignal } = {},
): Promise<Result<TarPushEndResult>> {
	const { signal } = options;
	const source: AsyncIterable<Uint8Array> =
		tar instanceof Uint8Array
			? (async function* () {
					yield tar;
				})()
			: tar;
	const iterator = source[Symbol.asyncIterator]();
	let open = true;
	const next = () =>
		iterator.next().then(
			(step) => {
				if (step.done) open = false;
				return step;
			},
			(error: unknown) => {
				open = false;
				throw error;
			},
		);
	try {
		if (signal?.aborted) return fail("aborted", `the push into ${dir} was aborted`);
		const begun = await client.call("tar.push.begin", { path: dir });
		if (!begun.ok) return begun;
		const { id } = begun.value;
		if (signal?.aborted) return abandon(client, id, fail("aborted", `the push into ${dir} was aborted`));
		const pending = Buffer.alloc(MAX_CHUNK_BYTES);
		let filled = 0;
		const send = async (): Promise<Result<unknown>> => {
			const wrote = await client.call("tar.push.write", { id, data: base64(pending.subarray(0, filled)) }, options);
			filled = 0;
			// A refused write ended the push in the daemon; an aborted one did not.
			return !wrote.ok && wrote.error.code === "aborted" ? abandon(client, id, wrote) : wrote;
		};
		try {
			for (;;) {
				const step = signal ? await orStopped(next(), signal) : await next();
				if (step === STOPPED) return abandon(client, id, fail("aborted", `the push into ${dir} was aborted`));
				if (step.done) break;
				const piece = step.value;
				for (let at = 0; at < piece.length; ) {
					const take = Math.min(MAX_CHUNK_BYTES - filled, piece.length - at);
					pending.set(piece.subarray(at, at + take), filled);
					filled += take;
					at += take;
					if (filled === MAX_CHUNK_BYTES) {
						const wrote = await send();
						if (!wrote.ok) return wrote;
					}
				}
			}
		} catch (error) {
			return abandon(client, id, fail("invalid", `the tar source failed: ${error instanceof Error ? error.message : String(error)}`));
		}
		if (filled > 0) {
			const wrote = await send();
			if (!wrote.ok) return wrote;
		}
		if (signal?.aborted) return abandon(client, id, fail("aborted", `the push into ${dir} was aborted`));
		return client.call("tar.push.end", { id }, options);
	} finally {
		if (open) letGo(iterator);
	}
}

/** `piece`, or STOPPED once `signal` aborts: a source that stalls must not hold a push open past an abort. Each piece
 *  waits on its own: a race of every piece against one promise for the whole push would keep them all until its end. */
function orStopped<T>(piece: Promise<T>, signal: AbortSignal): Promise<T | typeof STOPPED> {
	return new Promise((resolve, reject) => {
		const onAbort = () => resolve(STOPPED);
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
		piece.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
	});
}

/** Calls a source's return() once, without waiting on it (a stalled source may never answer); its errors are dropped. */
function letGo(iterator: AsyncIterator<unknown>): void {
	try {
		void Promise.resolve(iterator.return?.()).catch(() => {});
	} catch {
		// A return() that throws at once has nothing more to let go.
	}
}

/** Ends a push this side gave up on, then returns why. */
async function abandon<T>(client: ComputerClient, id: string, why: Result<T>): Promise<Result<T>> {
	await client.call("tar.push.end", { id });
	return why;
}

/**
 * Pulls the tar of a file or directory in the computer, a chunk each time the loop asks. The pull is ended, which frees
 * it in the daemon, when the archive ends, the loop is left, a read fails, or the signal aborts. `copiedOnly`: a tar that
 * does not come out of a downloaded copy (hosted/copied-read.ts) fails as invalid at its first read, and gives no byte.
 */
export function pullTarStream(client: ComputerClient, path: string, options: { signal?: AbortSignal; copiedOnly?: boolean; only?: readonly string[]; skipUnreadable?: boolean } = {}): PulledTar {
	const { signal, copiedOnly = false } = options;
	let settle!: (result: Result<{ bytes: number }>) => void;
	const done = new Promise<Result<{ bytes: number }>>((resolve) => (settle = resolve));
	const aborted: ComputerError = { code: "aborted", message: `the pull of ${path} was aborted` };
	const thrown = (error: ComputerError) => new Error(error.message, { cause: error });
	async function* chunks(): AsyncGenerator<Uint8Array> {
		if (signal?.aborted) {
			settle({ ok: false, error: aborted });
			throw thrown(aborted);
		}
		const begun = await client.call("tar.pull.begin", { path, ...(options.only ? { only: options.only } : {}), ...(options.skipUnreadable ? { skipUnreadable: true } : {}) });
		if (!begun.ok) {
			settle(begun);
			throw thrown(begun.error);
		}
		const { id } = begun.value;
		const end = () => client.call("tar.pull.end", { id });
		const onAbort = () => void end().then(() => settle({ ok: false, error: aborted }));
		signal?.addEventListener("abort", onAbort, { once: true });
		let ended: Result<{ bytes: number }> = fail("aborted", `the loop over the pull of ${path} was left before its end`);
		let bytes = 0;
		try {
			for (;;) {
				// An aborted signal, even one aborted while the pull began, fails this read before it is sent.
				const read = await client.call("tar.pull.read", { id }, { signal });
				if (!read.ok) {
					ended = read;
					throw thrown(read.error);
				}
				if (copiedOnly && !readFromCopy(read)) {
					const none: ComputerError = { code: "invalid", message: `no copy of the tar of ${path} could be made` };
					ended = { ok: false, error: none };
					throw thrown(none);
				}
				const data = Buffer.from(read.value.data, "base64");
				bytes += data.length;
				if (data.length > 0) yield data;
				if (read.value.eof) {
					ended = ok({ bytes });
					return;
				}
			}
		} finally {
			signal?.removeEventListener("abort", onAbort);
			await end();
			settle(ended);
		}
	}
	return { chunks: chunks(), done };
}

/** Pulls the tar of a file or directory in the computer, whole. */
export async function pullTar(client: ComputerClient, path: string, options: { signal?: AbortSignal } = {}): Promise<Result<Uint8Array>> {
	const { chunks, done } = pullTarStream(client, path, options);
	const parts: Uint8Array[] = [];
	try {
		for await (const chunk of chunks) parts.push(chunk);
	} catch {
		// done says why.
	}
	const ended = await done;
	return ended.ok ? ok(Buffer.concat(parts)) : ended;
}
