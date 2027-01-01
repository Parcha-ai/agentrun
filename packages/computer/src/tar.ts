// Just enough tar to move a folder through computerd's tar.push and tar.pull without the host's tar, streaming both
// ways: ustar out, with a pax header for a name or a link target past ustar's 100 bytes; ustar, pax and GNU long names
// in, one entry at a time, so what is held is one entry, never the archive. A file's body may also move in pieces, out
// (TarEntry.chunks) and in (untarPieces), so what is held is one piece of it, never the file.

export interface TarEntry {
	name: string;
	type: "file" | "dir" | "symlink" | "other";
	mode: number;
	body?: Uint8Array;
	/**
	 * A file's bytes as they come, in place of `body`: exactly `size` of them, or the archive fails where they end short
	 * or run past it. untarPieces gives a file's body this way.
	 */
	chunks?: AsyncIterable<Uint8Array>;
	/** How many bytes `chunks` gives. */
	size?: number;
	link?: string;
	/**
	 * The mtime its header carries, in whole seconds since the epoch, 0 to MAX_TAR_MTIME (ustar's 11 octal digits, 2242);
	 * now where none is given. Any other value is refused (a RangeError) before the entry is written. untar includes it with { mtime: true }.
	 */
	mtime?: number;
}

/** The latest mtime a ustar header holds: 11 octal digits of seconds. */
const MAX_TAR_MTIME = 8 ** 11 - 1;

const BLOCK = 512;
const END = Buffer.alloc(2 * BLOCK);
const TYPE_FLAG = { file: "0", dir: "5", symlink: "2", other: "0" } as const;
const pad = (length: number) => Buffer.alloc((BLOCK - (length % BLOCK)) % BLOCK);

function header(name: string, type: string, mode: number, size: number, link: string, mtime = Math.floor(Date.now() / 1000)): Buffer {
	const block = Buffer.alloc(BLOCK);
	const field = (at: number, length: number, value: string) => block.write(value, at, length, "utf8");
	const octal = (value: number, width: number) => `${value.toString(8).padStart(width - 1, "0")}\0`;
	field(0, 100, name);
	field(100, 8, octal(mode, 8));
	field(108, 8, octal(0, 8));
	field(116, 8, octal(0, 8));
	field(124, 12, octal(size, 12));
	field(136, 12, octal(mtime, 12));
	field(148, 8, "        ");
	field(156, 1, type);
	field(157, 100, link);
	field(257, 6, "ustar\0");
	field(263, 2, "00");
	let sum = 0;
	for (const byte of block) sum += byte;
	field(148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
	return block;
}

/** One pax record, "<length> key=value\n", its length counting its own digits. */
function record(key: string, value: string): string {
	const rest = Buffer.byteLength(` ${key}=${value}\n`);
	let length = rest + String(rest).length;
	if (String(length).length !== String(rest).length) length = rest + String(length).length;
	return `${length} ${key}=${value}\n`;
}

/** An entry's blocks before its body: a pax header first where its name or link does not fit ustar's 100 bytes, then its own, for a body of `size` bytes. */
function heads(entry: TarEntry, size: number): Buffer[] {
	const { mtime } = entry;
	if (mtime !== undefined && !(Number.isInteger(mtime) && mtime >= 0 && mtime <= MAX_TAR_MTIME)) {
		throw new RangeError(`${entry.name}: mtime ${mtime} is no whole number of seconds from 0 to ${MAX_TAR_MTIME}, which a ustar header holds`);
	}
	const link = entry.link ?? "";
	const records = [...(Buffer.byteLength(entry.name) > 100 ? [record("path", entry.name)] : []), ...(Buffer.byteLength(link) > 100 ? [record("linkpath", link)] : [])].join("");
	const blocks: Buffer[] = [];
	if (records !== "") {
		const pax = Buffer.from(records);
		blocks.push(header("././@PaxHeader", "x", 0o644, pax.length, ""), pax, pad(pax.length));
	}
	blocks.push(header(entry.name, TYPE_FLAG[entry.type], entry.mode, size, link, entry.mtime));
	return blocks;
}

/** A TarEntry whose body, if any, is whole: what tarEntry and tarOf write. A file given as chunks is tarStream's alone. */
export type WholeTarEntry = TarEntry & { chunks?: undefined };

/** One entry's blocks: a pax header first where its name or link does not fit ustar's 100 bytes, then its own, its body
 *  and the padding. An entry given as chunks is refused (a TypeError), never written empty: tarStream writes one. */
export function tarEntry(entry: WholeTarEntry): Buffer[] {
	if ((entry as TarEntry).chunks !== undefined) throw new TypeError(`${entry.name}: a file given as chunks is written by tarStream, never tarEntry or tarOf`);
	const given = entry.type === "file" ? entry.body : undefined;
	// A view of the bytes given, not a copy: what is held is the entry's body once.
	const body = given === undefined ? Buffer.alloc(0) : Buffer.from(given.buffer, given.byteOffset, given.byteLength);
	return [...heads(entry, body.length), body, pad(body.length)];
}

/** A whole archive of these entries (each whole: one given as chunks is refused, as tarEntry refuses it). */
export function tarOf(entries: readonly WholeTarEntry[]): Buffer {
	return Buffer.concat([...entries.flatMap(tarEntry), END]);
}

/** A file entry whose bytes come as `chunks`: its header, each chunk as it comes, then the padding. Bytes that end short
 *  of `size` or run past it fail it in words, before a block past the header's size is given. */
async function* piecedEntry(entry: TarEntry, chunks: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
	const size = entry.size ?? Number.NaN;
	if (!sized(size)) throw new RangeError(`${entry.name}: size ${entry.size} is no count of bytes`);
	yield* heads(entry, size);
	let sent = 0;
	for await (const chunk of chunks) {
		if (chunk.length === 0) continue;
		sent += chunk.length;
		if (sent > size) throw new Error(`${entry.name}: its bytes ran past the ${size} its header gave`);
		yield chunk;
	}
	if (sent < size) throw new Error(`${entry.name}: its bytes ended at ${sent}, short of the ${size} its header gave`);
	const padding = pad(size);
	if (padding.length > 0) yield padding;
}

/** An archive of these entries as it is made: each entry's blocks as it comes (a file given as chunks, piece by piece), then the end. */
export async function* tarStream(entries: AsyncIterable<TarEntry> | Iterable<TarEntry>): AsyncGenerator<Uint8Array> {
	for await (const entry of entries) {
		if (entry.type === "file" && entry.chunks !== undefined) yield* piecedEntry(entry, entry.chunks);
		else yield* tarEntry(entry as WholeTarEntry);
	}
	yield END;
}

const text = (block: Buffer, at: number, length: number) => {
	const raw = block.subarray(at, at + length);
	const end = raw.indexOf(0);
	return raw.subarray(0, end < 0 ? raw.length : end).toString("utf8");
};
const number = (block: Buffer, at: number, length: number) => Number.parseInt(text(block, at, length).trim() || "0", 8);
/** A size an entry can have: a whole number of bytes, 0 or more (a negative or unreadable one would never be consumed). */
const sized = (size: number) => Number.isSafeInteger(size) && size >= 0;

/** Reads pax records: "<len> key=value\n" each. */
function pax(body: Buffer): Record<string, string> {
	const records: Record<string, string> = {};
	let at = 0;
	while (at < body.length) {
		const space = body.indexOf(0x20, at);
		if (space < 0) break;
		const length = Number.parseInt(body.subarray(at, space).toString("utf8"), 10);
		if (!(length > 0)) break;
		const line = body.subarray(space + 1, at + length - 1).toString("utf8");
		const equals = line.indexOf("=");
		if (equals > 0) records[line.slice(0, equals)] = line.slice(equals + 1);
		at += length;
	}
	return records;
}

/** A timestamp we can write back to ustar. PAX uses decimal seconds, optionally fractional.
 * A missing or unrepresentable time leaves the writer to supply its default. Zero is a real timestamp. */
function entryTime(block: Buffer, paxTime?: string): number | undefined {
	const raw = text(block, 136, 12).trim();
	const mtime = paxTime === undefined
		? (/^[0-7]+$/.test(raw) ? Number.parseInt(raw, 8) : NaN)
		: (/^\d+(?:\.\d+)?$/.test(paxTime) ? Number.parseInt(paxTime, 10) : NaN);
	return mtime <= MAX_TAR_MTIME ? mtime : undefined;
}

/**
 * An archive read as its bytes come: push() takes a chunk and answers the entries it finished, each whole. Bytes are
 * joined only once an entry's are all here, so a large body is copied once. Throws in words on a header whose checksum
 * is wrong; finish() throws where the bytes end inside an entry. `take`, where given, is asked for each entry's size at
 * its header, before its bytes are held: false throws in words, so a reader never holds more than `take` allows.
 */
export class TarReader {
	#parts: Buffer[] = [];
	#length = 0;
	#next: { path?: string; linkpath?: string; size?: number; mtime?: string } = {};
	readonly #mtime: boolean;
	#globalTime?: string;
	#ended = false;
	readonly #take: ((bytes: number) => boolean) | undefined;
	/** Whether the header held now was given to take. */
	#taken = false;

	constructor(options: { take?: (bytes: number) => boolean; mtime?: boolean } = {}) {
		this.#mtime = options.mtime === true;
		this.#take = options.take;
	}

	/** The first n bytes held, joined, or undefined while fewer are here. */
	#peek(n: number): Buffer | undefined {
		if (this.#length < n) return undefined;
		if ((this.#parts[0]?.length ?? 0) < n) this.#parts = [Buffer.concat(this.#parts, this.#length)];
		return (this.#parts[0] as Buffer).subarray(0, n);
	}

	#drop(n: number): void {
		const first = this.#parts[0] as Buffer;
		this.#parts[0] = first.subarray(n);
		if (this.#parts[0].length === 0) this.#parts.shift();
		this.#length -= n;
	}

	push(chunk: Uint8Array): TarEntry[] {
		if (this.#ended || chunk.length === 0) return [];
		this.#parts.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
		this.#length += chunk.length;
		const entries: TarEntry[] = [];
		for (;;) {
			const head = this.#peek(BLOCK);
			if (head === undefined) return entries;
			if (head.every((byte) => byte === 0)) {
				this.#ended = true;
				this.#parts = [];
				this.#length = 0;
				return entries;
			}
			let sum = 0;
			for (let at = 0; at < BLOCK; at++) sum += at >= 148 && at < 156 ? 0x20 : (head[at] as number);
			if (sum !== number(head, 148, 8)) throw new Error(`the archive has a header whose checksum is not its bytes' (${JSON.stringify(text(head, 0, 100))})`);
			const flag = text(head, 156, 1) || "0";
			const size = flag === "x" || flag === "g" || flag === "L" || flag === "K" ? number(head, 124, 12) : (this.#next.size ?? number(head, 124, 12));
			if (!sized(size)) throw new Error(`the archive has a header whose size is no count of bytes (${JSON.stringify(text(head, 0, 100))})`);
			if (!this.#taken && this.#take !== undefined && !this.#take(size)) throw new Error(`the archive has an entry of ${size} bytes, more than may be read (${JSON.stringify(this.#next.path ?? text(head, 0, 100))})`);
			this.#taken = true;
			const whole = this.#peek(BLOCK + size + ((BLOCK - (size % BLOCK)) % BLOCK));
			if (whole === undefined) return entries;
			const body = Buffer.from(whole.subarray(BLOCK, BLOCK + size));
			const block = Buffer.from(head);
			this.#drop(whole.length);
			this.#taken = false;
			const entry = this.#entry(block, flag, body);
			if (entry !== undefined) entries.push(entry);
		}
	}

	#entry(block: Buffer, flag: string, body: Buffer): TarEntry | undefined {
		if (flag === "x") {
			const records = pax(body);
			const size = records.size === undefined ? this.#next.size : /^\d+$/.test(records.size) ? Number(records.size) : Number.NaN;
			if (size !== undefined && !sized(size)) throw new Error(`the archive has a pax size that is no count of bytes (${JSON.stringify(records.size)})`);
			this.#next = { mtime: records.mtime ?? this.#next.mtime, path: records.path ?? this.#next.path, linkpath: records.linkpath ?? this.#next.linkpath, ...(size === undefined ? {} : { size }) };
			return undefined;
		}
		if (flag === "g") {
			if (this.#mtime) {
				const value = pax(body).mtime;
				if (value !== undefined) this.#globalTime = value || undefined;
			}
			return undefined;
		}
		if (flag === "L" || flag === "K") {
			const value = body.toString("utf8").replace(/\0+$/, "");
			this.#next = flag === "L" ? { ...this.#next, path: value } : { ...this.#next, linkpath: value };
			return undefined;
		}
		const prefix = text(block, 345, 155);
		const name = this.#next.path ?? (prefix ? `${prefix}/${text(block, 0, 100)}` : text(block, 0, 100));
		const link = this.#next.linkpath ?? text(block, 157, 100);
		const mtime = this.#mtime ? entryTime(block, this.#next.mtime ?? this.#globalTime) : undefined;
		this.#next = {};
		const type = flag === "0" || flag === "7" ? "file" : flag === "5" ? "dir" : flag === "2" ? "symlink" : "other";
		const mode = number(block, 100, 8) & 0o7777;
		return { name, type, mode, ...(mtime === undefined ? {} : { mtime }), ...(type === "file" ? { body } : {}), ...(type === "symlink" ? { link } : {}) };
	}

	/** Throws in words where the bytes ended inside an entry; a short tail of no whole header, or none, is the end. */
	finish(): void {
		const head = this.#ended ? undefined : this.#peek(BLOCK);
		if (head !== undefined) throw new Error(`the archive ends inside ${this.#next.path ?? text(head, 0, 100)}`);
	}
}

/** Every entry of an archive, in order. Throws in words on an archive it cannot read. */
export function untar(bytes: Uint8Array, options: { mtime?: boolean } = {}): TarEntry[] {
	const reader = new TarReader(options);
	const entries = reader.push(bytes);
	reader.finish();
	return entries;
}

/** The entries of an archive as its chunks come, each whole (`take` as TarReader's). Throws in words on an archive it cannot read. */
export async function* untarStream(chunks: AsyncIterable<Uint8Array>, options: { take?: (bytes: number) => boolean } = {}): AsyncGenerator<TarEntry> {
	const reader = new TarReader(options);
	for await (const chunk of chunks) yield* reader.push(chunk);
	reader.finish();
}

/** An archive's bytes as its chunks come, read a few at a time: a header joined, a body handed on piece by piece. */
class ByteSource {
	readonly #iterator: AsyncIterator<Uint8Array>;
	#parts: Buffer[] = [];
	#length = 0;
	#done = false;

	constructor(chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>) {
		this.#iterator =
			Symbol.asyncIterator in chunks
				? chunks[Symbol.asyncIterator]()
				: (async function* () {
						yield* chunks;
					})();
	}

	/** Whether n bytes are held, after reading chunks until they are or the source ends. */
	async fill(n: number): Promise<boolean> {
		while (this.#length < n && !this.#done) {
			const step = await this.#iterator.next();
			if (step.done) {
				this.#done = true;
				break;
			}
			const chunk = step.value;
			if (chunk.length === 0) continue;
			this.#parts.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
			this.#length += chunk.length;
		}
		return this.#length >= n;
	}

	/** The first n bytes held (fill(n) answered true), as a copy of their own. */
	take(n: number): Buffer {
		const taken = Buffer.alloc(n);
		for (let at = 0; at < n; ) at += this.#copy(taken, at, n - at);
		return taken;
	}

	#copy(into: Buffer, at: number, most: number): number {
		const first = this.#parts[0] as Buffer;
		const n = Math.min(most, first.length);
		first.copy(into, at, 0, n);
		this.#drop(n);
		return n;
	}

	#drop(n: number): void {
		const first = this.#parts[0] as Buffer;
		if (n === first.length) this.#parts.shift();
		else this.#parts[0] = first.subarray(n);
		this.#length -= n;
	}

	/** At most `most` of the next bytes, as they came (a view, never joined), or undefined where the source ended. */
	async piece(most: number): Promise<Buffer | undefined> {
		if (this.#length === 0 && !(await this.fill(1))) return undefined;
		const first = this.#parts[0] as Buffer;
		const piece = first.subarray(0, Math.min(most, first.length));
		this.#drop(piece.length);
		return piece;
	}

	/** Whether n bytes were there to pass over. */
	async skip(n: number): Promise<boolean> {
		for (let left = n; left > 0; ) {
			const piece = await this.piece(left);
			if (piece === undefined) return false;
			left -= piece.length;
		}
		return true;
	}

	/** The rest of the source read and dropped, so a pull runs to its end. */
	async drain(): Promise<void> {
		this.#parts = [];
		this.#length = 0;
		while (!this.#done) if ((await this.#iterator.next()).done) this.#done = true;
	}

	/** The source let go where it was not read to its end. */
	async close(): Promise<void> {
		if (this.#done) return;
		this.#done = true;
		await this.#iterator.return?.();
	}
}

/**
 * The entries of an archive as its chunks come, a file's body never held whole: each file entry has `size` and `chunks`,
 * its bytes as they come, in place of `body`. Read a file's chunks before asking for the next entry; what is left of
 * them then is passed over. Throws in words on an archive it cannot read, where TarReader would; `take` as TarReader's,
 * asked for each entry's size at its header, before any of its bytes are read. Leaving the loop lets the source go.
 */
export async function* untarPieces(chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, options: { take?: (bytes: number) => boolean; maxMetadata?: number } = {}): AsyncGenerator<TarEntry> {
	const { take } = options;
	const source = new ByteSource(chunks);
	let next: { path?: string; linkpath?: string; size?: number } = {};
	try {
		for (;;) {
			// A short tail of no whole header, or none, is the end.
			if (!(await source.fill(BLOCK))) return;
			const head = source.take(BLOCK);
			if (head.every((byte) => byte === 0)) {
				await source.drain();
				return;
			}
			let sum = 0;
			for (let at = 0; at < BLOCK; at++) sum += at >= 148 && at < 156 ? 0x20 : (head[at] as number);
			if (sum !== number(head, 148, 8)) throw new Error(`the archive has a header whose checksum is not its bytes' (${JSON.stringify(text(head, 0, 100))})`);
			const flag = text(head, 156, 1) || "0";
			const meta = flag === "x" || flag === "g" || flag === "L" || flag === "K";
			const size = meta ? number(head, 124, 12) : (next.size ?? number(head, 124, 12));
			if (!sized(size)) throw new Error(`the archive has a header whose size is no count of bytes (${JSON.stringify(text(head, 0, 100))})`);
			if (take !== undefined && !take(size)) throw new Error(`the archive has an entry of ${size} bytes, more than may be read (${JSON.stringify(next.path ?? text(head, 0, 100))})`);
			const padding = (BLOCK - (size % BLOCK)) % BLOCK;
			const ends = () => new Error(`the archive ends inside ${next.path ?? text(head, 0, 100)}`);
			if (meta) {
				if (options.maxMetadata !== undefined && size > options.maxMetadata) throw new Error("Tar metadata is too large");
				if (!(await source.fill(size + padding))) throw ends();
				const body = source.take(size + padding).subarray(0, size);
				if (flag === "x") {
					const records = pax(body);
					const paxSize = records.size === undefined ? next.size : /^\d+$/.test(records.size) ? Number(records.size) : Number.NaN;
					if (paxSize !== undefined && !sized(paxSize)) throw new Error(`the archive has a pax size that is no count of bytes (${JSON.stringify(records.size)})`);
					next = { path: records.path ?? next.path, linkpath: records.linkpath ?? next.linkpath, ...(paxSize === undefined ? {} : { size: paxSize }) };
				} else if (flag === "L" || flag === "K") {
					const value = body.toString("utf8").replace(/\0+$/, "");
					next = flag === "L" ? { ...next, path: value } : { ...next, linkpath: value };
				}
				continue;
			}
			const prefix = text(head, 345, 155);
			const name = next.path ?? (prefix ? `${prefix}/${text(head, 0, 100)}` : text(head, 0, 100));
			const link = next.linkpath ?? text(head, 157, 100);
			next = {};
			const type = flag === "0" || flag === "7" ? "file" : flag === "5" ? "dir" : flag === "2" ? "symlink" : "other";
			const mode = number(head, 100, 8) & 0o7777;
			let left = size;
			if (type === "file") {
				const body = async function* (): AsyncGenerator<Uint8Array> {
					while (left > 0) {
						const piece = await source.piece(left);
						if (piece === undefined) throw new Error(`the archive ends inside ${name}`);
						left -= piece.length;
						yield piece;
					}
				};
				yield { name, type, mode, size, chunks: body() };
			} else {
				yield { name, type, mode, ...(type === "symlink" ? { link } : {}) };
			}
			if (!(await source.skip(left + padding))) throw new Error(`the archive ends inside ${name}`);
		}
	} finally {
		await source.close();
	}
}
