// A files.read past one chunk on a host with download (src/host.ts): the daemon answers the first chunk, as it answers
// every read, and the rest comes from one copy of the file, made as the daemon's user (read-stage, held to the size the
// daemon read and one byte) and downloaded whole, held to that size as it comes.
// On Daytona the bridge is a session command's log, read at about 0.3 MB/s (the sandbox bench, 11-25); its toolbox's
// files/download is not. The daemon's read is the check: a file it refuses is never copied, and the copy, opened as its
// user, holds what that user can read and nothing more, whatever the path names by the time it is copied. A tar.pull
// takes the same way out: once the daemon has begun it (its check), the tar is made as the daemon's user (tree-stage)
// and downloaded whole, and its reads are answered from that copy. The copy is the calling user's alone (read-stage's
// comment, ./scripts.ts), the user the vendor's download opens it as. A copy that fails leaves the read the daemon's,
// and says why (note), in this file's own words.
import { randomBytes } from "node:crypto";
import { posix } from "node:path";
import type { MachineHost } from "../host.js";
import type { ComputerConnection } from "../provider.js";
import { type ComputerClient, type DaemonMethod, type DaemonMethods, type FilesReadParams, MAX_CHUNK_BYTES, type TarPullBeginParams, type TarPullBeginResult, type TarPullReadParams } from "../protocol.js";
import { type ComputerError, ok, type Result } from "../result.js";
import { MAX_READ_BYTES } from "../surface/core.js";
import { hostCall, type RunResult, runToExit, untilAborted } from "./process.js";
import { READ_COPIES, readStage, readUnstage, treeStage } from "./scripts.js";

export interface DownloadBounds {
	/** Each of read-stage and read-unstage, and the daemon's read of its own /proc/self/status. */
	execMs: number;
	/** The download of one copy. */
	downloadMs: number;
}

/**
 * An absolute path as computerd's files.read opens it: cleaned first (filepath.Clean, files.go cleanPath), so a ".."
 * takes off the name before it, a symlinked directory's or not. read-stage's cat opens the path as given, where a ".."
 * after a link leaves the link's target: it is given this one, the file the daemon read.
 */
const cleaned = (path: string) => posix.resolve(path);

/** A read the daemon may answer from a copy: an absolute path outside /proc (whose self is the reader's), a whole chunk. */
const copyable = ({ path, length }: FilesReadParams) => path.startsWith("/") && !cleaned(path).startsWith("/proc/") && (length === undefined || length === MAX_CHUNK_BYTES);

/** The bytes one connection's copies may hold at once: two files at the read limit. */
const COPIES_BYTES = 2 * MAX_READ_BYTES;

/**
 * The most bytes the pulls' copies of one connection hold at once. A copy is made one at a time, with what the copies
 * still held leave of this as its tar's file-size limit (tree-stage's, in 512-byte blocks): a tar past it is cut off,
 * and its pull is the daemon's. A copy is held from its download until its pull's end, its last read, or the
 * connection's close, so a pull read once and left holds its room until then.
 */
export const TREE_COPY_BYTES = 256 * 1024 * 1024;

/**
 * The most bytes one download may bring into memory: the largest copy this adapter ever asks for (a pull's tar, at most
 * TREE_COPY_BYTES; a file's copy is at most MAX_READ_BYTES). Each download is held to its own copy's size below it; this
 * is the bound of a host's download given none.
 */
export const MAX_DOWNLOAD_BYTES = Math.max(TREE_COPY_BYTES, MAX_READ_BYTES);

/** A copy that fails for a reason said less than this long ago on its connection is counted, and said with the next. */
export const SAY_AGAIN_MS = 60_000;

/**
 * Why a stage made no copy, in one of these few words: its own output names files of the run, and the words here go to
 * the server's log. Both streams are looked at: a host whose one-shot run joins them (Daytona's) gives all in stdout. tar says a file changed, shrank or went while it read it, and fails for each; so does find.
 */
function stageWords({ exitCode, stdout, stderr }: RunResult): string {
	const said = `${stdout}\n${stderr}`;
	if (/changed as we read it|removed before we read it|shrank by/i.test(said)) return "it changed while it was copied";
	if (/file too large|file size limit/i.test(said)) return "it is past the room left for copies";
	if (/no space left/i.test(said)) return "the computer has no space left for the copy";
	if (/permission denied|operation not permitted/i.test(said)) return "a part of it may not be read or copied";
	if (/no such file|not found/i.test(said)) return "a file or a program of the copy was not there";
	return `the copy exited ${exitCode}`;
}

/** A failed call's words, without what it was called for: its code, and the vendor's status where it gave one. */
function callWords(step: string, { code, status }: ComputerError): string {
	return `${step} failed: ${code}${status === undefined ? "" : ` ${status}`}`;
}

/** A pull the daemon began: the copy of its tar starts at its first read, and stop ends it; read is how far it was read. */
interface TreeCopy {
	path: string;
	stop: AbortController;
	read: number;
	bytes?: Promise<Uint8Array | undefined>;
	/** The bytes of its copy once held, counted against TREE_COPY_BYTES until the pull is let go. */
	held?: number;
}

/** A file a first chunk found worth copying: the copy starts at the first read past that chunk, and stop ends it. */
interface Copy {
	path: string;
	size: number;
	stop: AbortController;
	bytes?: Promise<Uint8Array | undefined>;
}

/**
 * connection, with every files.read past one chunk read from one downloaded copy after its first chunk. A first chunk
 * (offset 0, a whole chunk) whose file runs past it, and is at most the surface's read limit (MAX_READ_BYTES, all a copy
 * holds in memory), makes its file one to copy; a larger file is the daemon's, chunk by chunk. The copy starts at the
 * first read past that chunk, so a reader that stops at one chunk copies nothing. The reads after it, at the offsets the
 * first's reader asks for, are answered from the copy, as the daemon answers (eof once a read reaches the copy's size),
 * and the copy is let go at its end, at the next first chunk of its path, at any call of another method, which may change
 * a file, or, the oldest first, once the files to copy pass COPIES_BYTES in all. A copy let go while it is still coming
 * is stopped, and the reads waiting on it are the daemon's. A copy that fails at any step (the daemon's user unread,
 * read-stage refused, the download, a size other than the daemon read) leaves the daemon to answer every read, as on a
 * host with no download. The copy in the machine is removed once it is downloaded, without holding up the read. A close
 * of the connection or of its client lets every copy go: each read after it, or still waiting on a copy, is the closed
 * daemon client's (gone).
 *
 * A tar.pull of an absolute path outside /proc is read from a copy too. The daemon begins it, so a path it refuses is
 * never copied; at the pull's first read, tree-stage makes its tar as the daemon's user (one pull's at a time per
 * connection, within the room the copies still held leave of TREE_COPY_BYTES), it is downloaded and removed from the
 * machine, and the daemon's own pull is ended. Every read of the pull is then answered from the copy, as the daemon answers (maxBytes of it, fewer only at
 * its end, which eof marks), and the copy goes at its end, at tar.pull.end, or at the connection's close. A copy that
 * fails at any step (the daemon's user unread, tree-stage refused or cut off, the download) leaves the pull the
 * daemon's, from its first byte, since nothing of the copy was answered yet. A call of another method does not let a
 * pull's copy go: once read from, the daemon's pull is ended, and the copy is the one tar of the pull there is.
 *
 * note: a copy that fails, of a file's or a pull's, is said there with its reason (stageWords, callWords, or that the
 * copies still held left it no room), never with a path or a byte of a file: the reads still answer, through the daemon,
 * only slower. The same reason is said again SAY_AGAIN_MS later at the earliest, with how many copies failed for it
 * meanwhile. A copy let go (stopped, or the connection closed) did not fail and says nothing.
 */
export function downloadingConnection(
	host: MachineHost,
	download: NonNullable<MachineHost["download"]>,
	id: string,
	connection: ComputerConnection,
	bounds: DownloadBounds,
	note?: (words: string) => void,
): ComputerConnection {
	const { client } = connection;
	const copies = new Map<string, Copy>();
	/** Pulls the daemon began, by its id. */
	const trees = new Map<string, TreeCopy>();
	/** The last pull's copy, so the next starts after it: one at a time. */
	let treeTurn: Promise<unknown> = Promise.resolve();
	let closed = false;
	let user: Promise<[string, string] | undefined> | undefined;
	/** When each reason was last said, and how many copies failed for it since. */
	const said = new Map<string, { at: number; more: number }>();

	/** Why the copy of a file or a pull failed, said on note; nothing where signal aborted (the copy was let go). */
	const failed = (signal: AbortSignal, what: "file" | "pull", why: string, room?: number): undefined => {
		if (closed || signal.aborted || note === undefined) return undefined;
		const reason = `${what}: ${why}`;
		const last = said.get(reason);
		if (last !== undefined && Date.now() - last.at < SAY_AGAIN_MS) {
			last.more += 1;
			return undefined;
		}
		said.set(reason, { at: Date.now(), more: 0 });
		note(`a ${what} is read through the daemon, not a downloaded copy: ${why}${room === undefined ? "" : ` (room for ${room} bytes)`}${last?.more ? `; ${last.more} more since this was last said` : ""}`);
		return undefined;
	};

	/** The daemon's uid and gid, from its own /proc/self/status: each of its four ids the same, else none. */
	const userOf = () =>
		(user ??= (async () => {
			const status = await client.call("files.read", { path: "/proc/self/status" }, { signal: AbortSignal.timeout(bounds.execMs) });
			const text = status.ok ? Buffer.from(status.value.data, "base64").toString("utf8") : "";
			const ids = (name: string) => new RegExp(`^${name}:\\s+(\\d+)\\s+(\\d+)\\s+(\\d+)\\s+(\\d+)\\s*$`, "m").exec(text)?.slice(1) ?? [];
			const [uids, gids] = [ids("Uid"), ids("Gid")];
			const one = (found: string[]) => (found.length === 4 && found.every((each) => each === found[0]) ? found[0] : undefined);
			const [uid, gid] = [one(uids), one(gids)];
			if (uid !== undefined && gid !== undefined) return [uid, gid] as [string, string];
			user = undefined;
			return undefined;
		})());

	/**
	 * path's copy, downloaded until signal aborts: its bytes when they are size long, else undefined. The copy holds at
	 * most size and one byte of the file, so a file grown since the daemon read its size shows as one byte too many, never
	 * as all it has grown; the download stops past size, so no more of it than that comes into memory.
	 */
	const copyOf = async (path: string, size: number, signal: AbortSignal): Promise<Uint8Array | undefined> => {
		const who = await userOf();
		if (who === undefined) return failed(signal, "file", "the daemon's user could not be read");
		const copy = `${READ_COPIES}/${randomBytes(16).toString("hex")}`;
		const unstage = () => void runToExit(host, id, readUnstage(copy), { ms: bounds.execMs, what: `removing the copy of ${path}` });
		const what = `copying ${path} as the daemon's user`;
		const staged = await runToExit(host, id, readStage(who[0], who[1], path, copy, size + 1), { ms: bounds.execMs, signal, what });
		if (!staged.ok || staged.value.exitCode !== 0) {
			// One that never answered may yet write its copy.
			if (!staged.ok) unstage();
			return failed(signal, "file", staged.ok ? stageWords(staged.value) : callWords("the copy", staged.error));
		}
		const got = await hostCall(host, `downloading the copy of ${path}`, (ctx) => download(id, copy, ctx, size), bounds.downloadMs, signal);
		unstage();
		if (!got.ok) return failed(signal, "file", callWords("the download", got.error));
		return got.value.length === size ? got.value : failed(signal, "file", got.value.length > size ? "it grew while it was copied" : "its copy came short");
	};

	/** The tar of path's pull, made as the daemon's user within `blocks` 512-byte blocks and downloaded until signal
	 *  aborts: its bytes, else undefined. */
	const treeCopyOf = async (path: string, blocks: number, signal: AbortSignal): Promise<Uint8Array | undefined> => {
		const who = await userOf();
		if (signal.aborted) return undefined;
		if (who === undefined) return failed(signal, "pull", "the daemon's user could not be read");
		const copy = `${READ_COPIES}/${randomBytes(16).toString("hex")}`;
		const unstage = () => void runToExit(host, id, readUnstage(copy), { ms: bounds.execMs, what: `removing the tar of ${path}` });
		const what = `making the tar of ${path} as the daemon's user`;
		const staged = await runToExit(host, id, treeStage(who[0], who[1], path, copy, blocks), { ms: bounds.execMs, signal, what });
		if (!staged.ok || staged.value.exitCode !== 0) {
			if (!staged.ok) unstage();
			return failed(signal, "pull", staged.ok ? stageWords(staged.value) : callWords("the copy", staged.error), blocks * 512);
		}
		const got = await hostCall(host, `downloading the tar of ${path}`, (ctx) => download(id, copy, ctx, blocks * 512), bounds.downloadMs, signal);
		unstage();
		return got.ok ? got.value : failed(signal, "pull", callWords("the download", got.error));
	};

	/** The 512-byte blocks the copies still held leave of TREE_COPY_BYTES. */
	const roomBlocks = () => {
		let held = 0;
		for (const each of trees.values()) held += each.held ?? 0;
		return Math.floor((TREE_COPY_BYTES - held) / 512);
	};

	/** pullId's copy, one at a time: made after the last pull's copy settles, within the room the copies still held leave;
	 *  once it is held, the daemon's pull is ended. */
	const treeBytes = (pullId: string, tree: TreeCopy): Promise<Uint8Array | undefined> => {
		const made = treeTurn.then(() => {
			const blocks = roomBlocks();
			if (blocks < 1) return failed(tree.stop.signal, "pull", "the copies still held leave it no room");
			return tree.stop.signal.aborted ? undefined : treeCopyOf(tree.path, blocks, tree.stop.signal);
		});
		// The turn waits for the copy and keeps none of its bytes.
		treeTurn = made.then(
			() => undefined,
			() => undefined,
		);
		return made.then(
			async (bytes) => {
				if (bytes === undefined || tree.stop.signal.aborted) return undefined;
				tree.held = bytes.length;
				// The daemon's tar is no longer read: its pull is ended, and frees its slot of the daemon's MaxPulls.
				await client.call("tar.pull.end", { id: pullId }).catch(() => undefined);
				return bytes;
			},
			() => undefined,
		);
	};

	/** key's copy let go, and stopped if it is still coming. */
	const letGo = (key: string) => {
		copies.get(key)?.stop.abort();
		copies.delete(key);
	};
	const letAllGo = () => {
		for (const key of copies.keys()) letGo(key);
	};
	const drop = () => {
		closed = true;
		letAllGo();
		for (const tree of trees.values()) tree.stop.abort();
		trees.clear();
	};

	/** A tar.pull's call: begin noted for a copy, read answered from the copy where it is held, end lets it go. */
	const pullCall = async <M extends DaemonMethod>(method: M, params: DaemonMethods[M]["params"], options?: { signal?: AbortSignal }): Promise<Result<DaemonMethods[M]["result"]>> => {
		if (method === "tar.pull.begin") {
			const begun = await client.call(method, params, options);
			const { path } = params as TarPullBeginParams;
			if (begun.ok && !closed && path.startsWith("/") && !cleaned(path).startsWith("/proc/")) {
				trees.set((begun.value as TarPullBeginResult).id, { path: cleaned(path), stop: new AbortController(), read: 0 });
			}
			return begun;
		}
		if (method === "tar.pull.end") {
			const { id: pullId } = params as { id: string };
			trees.get(pullId)?.stop.abort();
			trees.delete(pullId);
			return client.call(method, params, options);
		}
		const { id: pullId, maxBytes } = params as TarPullReadParams;
		const tree = trees.get(pullId);
		const size = maxBytes ?? MAX_CHUNK_BYTES;
		if (tree === undefined || !Number.isSafeInteger(size) || size < 1 || size > MAX_CHUNK_BYTES) return client.call(method, params, options);
		tree.bytes ??= treeBytes(pullId, tree);
		const bytes = await untilAborted(tree.bytes, [options?.signal, tree.stop.signal]);
		if (bytes === undefined) {
			// Nothing of the copy was answered (a copy is answered only once held), so the daemon's pull is read from its start.
			if (!options?.signal?.aborted) trees.delete(pullId);
			return client.call(method, params, options);
		}
		const data = bytes.subarray(tree.read, tree.read + size);
		tree.read += data.length;
		const eof = data.length < size;
		if (eof) trees.delete(pullId);
		return ok({ data: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64"), eof }) as Result<DaemonMethods[M]["result"]>;
	};

	const reading: ComputerClient = {
		async call<M extends DaemonMethod>(method: M, params: DaemonMethods[M]["params"], options?: { signal?: AbortSignal }): Promise<Result<DaemonMethods[M]["result"]>> {
			if (!closed && (method === "tar.pull.begin" || method === "tar.pull.read" || method === "tar.pull.end")) return pullCall(method, params, options);
			if (method !== "files.read" || closed) {
				letAllGo();
				return client.call(method, params, options);
			}
			const read = params as FilesReadParams;
			const offset = read.offset ?? 0;
			if (offset === 0) {
				letGo(read.path);
				const first = await client.call(method, params, options);
				const answer = first.ok ? (first.value as DaemonMethods["files.read"]["result"]) : undefined;
				if (answer !== undefined && !answer.eof && answer.size > MAX_CHUNK_BYTES && answer.size <= MAX_READ_BYTES && copyable(read)) {
					// Room for it within COPIES_BYTES: the oldest let go first.
					let held = answer.size;
					for (const each of copies.values()) held += each.size;
					for (const [key, each] of copies) {
						if (held <= COPIES_BYTES) break;
						held -= each.size;
						letGo(key);
					}
					copies.set(read.path, { path: cleaned(read.path), size: answer.size, stop: new AbortController() });
				}
				return first;
			}
			const copy = copies.get(read.path);
			const length = read.length ?? MAX_CHUNK_BYTES;
			if (copy === undefined || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > MAX_CHUNK_BYTES) return client.call(method, params, options);
			copy.bytes ??= copyOf(copy.path, copy.size, copy.stop.signal);
			const bytes = await untilAborted(copy.bytes, [options?.signal, copy.stop.signal]);
			if (bytes === undefined) {
				if (!options?.signal?.aborted) copies.delete(read.path);
				return client.call(method, params, options);
			}
			const data = bytes.subarray(offset, offset + length);
			const eof = data.length < length || offset + data.length >= bytes.length;
			if (eof) copies.delete(read.path);
			const answer: DaemonMethods["files.read"]["result"] = { data: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64"), eof, size: bytes.length };
			return ok(answer) as Result<DaemonMethods[M]["result"]>;
		},
		close() {
			drop();
			client.close();
		},
		brought: () => client.brought?.(),
	};
	return {
		...connection,
		client: reading,
		close() {
			drop();
			return connection.close();
		},
	};
}
