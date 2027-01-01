// A files.read past one chunk on a host with download (src/host.ts): the daemon answers the first chunk, as it answers
// every read, and the rest comes from one copy of the file, made as the daemon's user (read-stage, held to the size the
// daemon read and one byte) and downloaded whole, held to that size as it comes.
// On Daytona the bridge is a session command's log, read at about 0.3 MB/s (the sandbox bench, 11-25); its toolbox's
// files/download is not. The daemon's read is the check: a file it refuses is never copied, and the copy, opened as its
// user, holds what that user can read and nothing more, whatever the path names by the time it is copied. A tar.pull
// takes the same way out: once the daemon has begun it (its check), the tar is made as the daemon's user (tree-pieces)
// and downloaded piece by piece, and its reads are answered from those. The copy is the calling user's alone (read-stage's
// comment, ./scripts.ts), the user the vendor's download opens it as. A copy that fails leaves the read the daemon's,
// and says why (note), in this file's own words.
import { randomBytes } from "node:crypto";
import { posix } from "node:path";
import type { MachineHost } from "../host.js";
import type { ComputerConnection } from "../provider.js";
import { type ComputerClient, type DaemonMethod, type DaemonMethods, type FilesReadParams, MAX_CHUNK_BYTES, type TarPullBeginParams, type TarPullBeginResult, type TarPullReadParams } from "../protocol.js";
import { type ComputerError, fail, ok, type Result } from "../result.js";
import { MAX_READ_BYTES } from "../surface/core.js";
import { byCopies, fromCopy } from "./copied-read.js";
import { hostCall, pause, type RunResult, runToExit, untilAborted } from "./process.js";
import { READ_COPIES, readStage, readUnstage, treeNext, treePieces, treeUnstage } from "./scripts.js";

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

/** The bytes of one piece of a pull's tar (tree-pieces). A pull holds one piece at a time in memory, a tar of any size. */
export const TREE_PIECE_BYTES = 64 * 1024 * 1024;

/** The pulls of one connection read from their copies at once, each from its first piece to its end: with a piece in
 *  memory each, and two in the machine (tree-pieces). The others wait for a place in the order they asked. */
export const TREE_PULLS = 2;

/** The bounds of a pull's copy, a test's own in place of these. */
export interface TreeBounds {
	pieceBytes: number;
	/** How long a pull waits for a place while no other pull's copy moves: then it is the daemon's. */
	placeMs: number;
	/** How long the machine may take for one piece. */
	pieceMs: number;
}
const TREE_BOUNDS: TreeBounds = { pieceBytes: TREE_PIECE_BYTES, placeMs: 60_000, pieceMs: 5 * 60_000 };

/** How often a piece of a tar is asked for again where the call for it failed and said nothing of the tar: the piece stays in
 *  the machine until the one after it is asked for. For the first, whose call starts the tar, the tar is begun anew. */
const PIECE_AGAIN = 2;
/** The pause before it is asked for again, times the tries made. */
const PIECE_PAUSE_MS = 250;

/** How long a tar's pieces stay in the machine with no one asking for the next, in seconds: a runner that is gone. */
const TREE_IDLE_S = 1800;

/**
 * The most bytes one download may bring into memory: the largest copy this adapter ever asks for (a piece of a
 * pull's tar, TREE_PIECE_BYTES; a file's copy is at most MAX_READ_BYTES). Each download is held to its own copy's size below it; this
 * is the bound of a host's download given none.
 */
export const MAX_DOWNLOAD_BYTES = Math.max(TREE_PIECE_BYTES, MAX_READ_BYTES);

/** A copy that fails for a reason said less than this long ago on its connection is counted, and said with the next. */
export const SAY_AGAIN_MS = 60_000;

const CHANGED = "it changed while it was copied";

/**
 * Why a stage made no copy, in one of these few words: its own output names files of the run, and the words here go to
 * the server's log. Both streams are looked at: a host whose one-shot run joins them (Daytona's) gives all in stdout. tar says a file changed, shrank or went while it read it, and fails for each; so does find.
 */
function stageWords({ exitCode, stdout, stderr }: RunResult): string {
	const said = `${stdout}\n${stderr}`;
	if (/changed as we read it|removed before we read it|shrank by/i.test(said)) return CHANGED;
	if (/file too large|file size limit/i.test(said)) return "it is past the size a copy may have";
	if (/no space left/i.test(said)) return "the computer has no space left for the copy";
	if (/permission denied|operation not permitted/i.test(said)) return "a part of it may not be read or copied";
	if (/no such file|not found/i.test(said)) return "a file or a program of the copy was not there";
	return `the copy exited ${exitCode}`;
}

/** A failed call's words, without what it was called for: its code, and the vendor's status where it gave one. */
function callWords(step: string, { code, status }: ComputerError): string {
	return `${step} failed: ${code}${status === undefined ? "" : ` ${status}`}`;
}

/** A pull the daemon began: the copy of its tar starts at its first read, and stop ends it. */
interface TreeCopy {
	path: string;
	stop: AbortController;
	/** Its reads one after another: each answers from where the one before it stopped. */
	turn: Promise<unknown>;
	/** Its pieces' directory in the machine and the number of the piece held, once its copy began. */
	dir?: string;
	k: number;
	/** How often its tar was begun, and whether the call that began it last failed and said nothing of the tar. */
	begun: number;
	lost?: boolean;
	/** What of the piece held is not read yet, and whether no piece comes after it. */
	left: Uint8Array;
	last: boolean;
	/** Its copy could not go on after some of it was answered: the words each read after that answers, and whether a new
	 *  copy may come whole, as after a file that shrank or a download that broke off. */
	broke?: string;
	again?: boolean;
	/** Lets its place go (TREE_PULLS). */
	leave?: () => void;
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
 * A tar.pull of an absolute path outside /proc is read from a copy too, whatever its size. The daemon begins it, so a path
 * it refuses is never copied; at the pull's first read, tree-pieces makes its tar as the daemon's user, once, and cuts it
 * into pieces of TREE_PIECE_BYTES in the machine as it comes. Each piece is downloaded when the one before it is read
 * through, which is then removed from the machine; the daemon's own pull is ended once the first is held. Every read of the
 * pull is answered from the pieces, as the daemon answers (maxBytes of the tar, fewer only at its end, which eof marks).
 * TREE_PULLS pulls of the connection are read so at once, and the others wait: a pull waits for its place as long as the
 * ones before it are being read, and one that waits placeMs with no piece of theirs on its way and no read of theirs answered
 * (their reader waits for something this pull's reader holds) is the daemon's, so no two ever wait for each other.
 *
 * A copy that fails before its first piece is held (the daemon's user unread, tree-pieces refused, the download) leaves
 * the pull the daemon's, from its first byte. One that fails after that can't go on from the daemon, whose tar would be
 * another: the read answers invalid, as the daemon's does for a file that shrank while it was read,
 * noted as a copy's (fromCopy) where a new copy may come whole. A call of another method does not let a pull's copy go; its end, tar.pull.end and the
 * connection's close do, and take its pieces from the machine.
 *
 * note: a copy that fails, of a file's or a pull's, is said there with its reason (stageWords, callWords, or that it did
 * not get its turn), never with a path or a byte of a file: the reads still answer, through the daemon, only slower. The
 * same reason is said again SAY_AGAIN_MS later at the earliest, with how many copies failed for it meanwhile. A copy let
 * go (stopped, or the connection closed) did not fail and says nothing.
 */
export function downloadingConnection(
	host: MachineHost,
	download: NonNullable<MachineHost["download"]>,
	id: string,
	connection: ComputerConnection,
	bounds: DownloadBounds,
	note?: (words: string) => void,
	{ pieceBytes, placeMs, pieceMs }: TreeBounds = TREE_BOUNDS,
): ComputerConnection {
	const { client } = connection;
	const copies = new Map<string, Copy>();
	/** Pulls the daemon began, by its id. */
	const trees = new Map<string, TreeCopy>();
	/** The pulls that read from their copies, those that wait for a place, how many of the first have a piece on its way,
	 *  and when a read of a copy was last answered. */
	let placed = 0;
	const waiting: (() => void)[] = [];
	let coming = 0;
	let readAt = 0;
	let closed = false;
	let user: Promise<[string, string] | undefined> | undefined;
	/** When each reason was last said, and how many copies failed for it since. */
	const said = new Map<string, { at: number; more: number }>();

	/** Why the copy of a file or a pull failed, said on note; nothing where signal aborted (the copy was let go). `begun`: some
	 *  of it was answered, so the daemon can't go on from there. */
	const failed = (signal: AbortSignal, what: "file" | "pull", why: string, begun = false): undefined => {
		if (closed || signal.aborted || note === undefined) return undefined;
		const words = begun ? `a ${what}'s downloaded copy ended part way: ${why}` : `a ${what} is read through the daemon, not a downloaded copy: ${why}`;
		const last = said.get(words);
		if (last !== undefined && Date.now() - last.at < SAY_AGAIN_MS) {
			last.more += 1;
			return undefined;
		}
		said.set(words, { at: Date.now(), more: 0 });
		note(`${words}${last?.more ? `; ${last.more} more since this was last said` : ""}`);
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

	/** A place among the connection's TREE_PULLS, or undefined: signal aborted, or placeMs passed with no copy read. */
	const placeFor = async (signal: AbortSignal): Promise<(() => void) | undefined> => {
		let mine = placed < TREE_PULLS && waiting.length === 0;
		if (mine) placed++;
		else {
			let still = Date.now();
			const given = () => void (mine = true);
			waiting.push(given);
			while (!mine && !signal.aborted && Date.now() - still < placeMs) {
				await pause(Math.min(100, placeMs), signal);
				// A piece on its way has bounds of its own.
				still = coming > 0 ? Date.now() : Math.max(still, readAt);
			}
			if (!mine) {
				waiting.splice(waiting.indexOf(given), 1);
				return failed(signal, "pull", "no other pull's copy moved, so it did not wait longer for its turn");
			}
		}
		let left = false;
		return () => {
			if (left) return;
			left = true;
			// Handed to the next that waits, or free.
			const next = waiting.shift();
			if (next) next();
			else placed--;
		};
	};

	/** tree's pieces taken from the machine, without waiting for that. */
	const unstaged = (tree: TreeCopy) => {
		if (tree.dir === undefined) return;
		const { dir } = tree;
		tree.dir = undefined;
		void runToExit(host, id, treeUnstage(dir), { ms: bounds.execMs, what: `removing the tar of ${tree.path}` });
	};
	/** tree's copy ended: its place let go, and its pieces taken from the machine. */
	const treeOver = (tree: TreeCopy) => {
		tree.left = new Uint8Array();
		tree.leave?.();
		unstaged(tree);
	};

	/** The next piece of tree's tar held, the first one's making begun: whether there is more to read, or undefined where it failed. */
	const nextPiece = async (tree: TreeCopy): Promise<boolean | undefined> => {
		const { signal } = tree.stop;
		if (tree.last) return false;
		const k = tree.k + 1;
		// Nothing is said of a first piece that is tried again (treeRead).
		const broken = (why: string) => (tree.lost && tree.begun <= PIECE_AGAIN ? undefined : failed(signal, "pull", why, k > 1));
		const what = `making piece ${k} of the tar of ${tree.path}`;
		// treeOver may take tree.dir while a call here is under way.
		const dir = tree.dir ?? `${READ_COPIES}/${randomBytes(16).toString("hex")}`;
		let argv = treeNext(dir, k);
		if (k === 1) {
			const who = await userOf();
			if (signal.aborted) return undefined;
			if (who === undefined) return broken("the daemon's user could not be read");
			tree.dir = dir;
			argv = treePieces(who[0], who[1], tree.path, dir, pieceBytes, TREE_IDLE_S);
		}
		let answer: string;
		let lost = 0;
		// Whether the machine has said that it makes this piece: the first request begins the archive, each after it only asks.
		let making = k > 1;
		for (const end = Date.now() + pieceMs; ; argv = treeNext(dir, k)) {
			const made = await runToExit(host, id, argv, { ms: bounds.execMs, signal, what });
			// An exit nobody read (-1) is no answer either.
			const unanswered = !made.ok || made.value.exitCode === -1;
			if (unanswered && making && lost < PIECE_AGAIN && !signal.aborted && Date.now() < end) {
				await pause(PIECE_PAUSE_MS * ++lost, signal);
				if (signal.aborted) return undefined;
				continue;
			}
			if (!made.ok || made.value.exitCode !== 0) {
				const why = made.ok ? stageWords(made.value) : callWords("the copy", made.error);
				tree.again = unanswered || why === CHANGED;
				// One with no answer in all its time is not made again: the daemon's own line may well answer.
				tree.lost = !making && unanswered && (made.ok || made.error.code !== "timeout");
				return broken(why);
			}
			answer = made.value.stdout.trim();
			if (answer !== "wait") break;
			making = true;
			if (Date.now() > end) return broken("the copy took too long");
			// tree-next waits in the machine; one that answers at once is not asked without a pause.
			await pause(20, signal);
			if (signal.aborted) return undefined;
		}
		if (answer === "none") {
			tree.last = true;
			return false;
		}
		if (answer !== "more" && answer !== "last") return broken("the copy gave no answer it knows");
		const got = await hostCall(host, `downloading piece ${k} of the tar of ${tree.path}`, (ctx) => download(id, `${dir}/${k}`, ctx, pieceBytes), bounds.downloadMs, signal);
		if (!got.ok) {
			tree.again = true;
			return broken(callWords("the download", got.error));
		}
		// Every piece but the last is a whole one: a shorter one would leave a hole in the tar.
		if (answer === "more" ? got.value.length !== pieceBytes : got.value.length === 0) return broken("a piece of its copy came short");
		tree.k = k;
		tree.left = got.value;
		tree.last = answer === "last";
		return true;
	};

	const fetched = <T>(piece: Promise<T>): Promise<T> => {
		coming++;
		return piece.finally(() => {
			coming--;
			readAt = Date.now();
		});
	};

	/** Up to `size` more bytes of pullId's tar, fewer only at its end; undefined where nothing of the copy could be held. */
	const treeRead = async (pullId: string, tree: TreeCopy, size: number): Promise<Uint8Array | "broke" | undefined> => {
		const { signal } = tree.stop;
		if (tree.broke !== undefined) return "broke";
		if (tree.k === 0) {
			tree.leave ??= await placeFor(signal);
			if (tree.leave === undefined) return treeOver(tree), undefined;
			for (;;) {
				tree.begun++;
				tree.lost = false;
				if (await fetched(nextPiece(tree))) break;
				if (!tree.lost || tree.begun > PIECE_AGAIN || signal.aborted) return treeOver(tree), undefined;
				unstaged(tree);
				await pause(PIECE_PAUSE_MS * tree.begun, signal);
			}
			if (signal.aborted) return treeOver(tree), undefined;
			// The daemon's tar is no longer read: its pull is ended, and frees its slot of the daemon's MaxPulls.
			await client.call("tar.pull.end", { id: pullId }).catch(() => undefined);
		}
		const parts: Uint8Array[] = [];
		for (let need = size; need > 0; ) {
			if (tree.left.length === 0) {
				const more = await fetched(nextPiece(tree));
				if (more === undefined) {
					treeOver(tree);
					tree.broke = "its tar ended before it was whole";
					return "broke";
				}
				if (!more) break;
			}
			const part = tree.left.subarray(0, need);
			tree.left = tree.left.subarray(part.length);
			need -= part.length;
			parts.push(part);
		}
		readAt = Date.now();
		return parts.length === 1 ? (parts[0] as Uint8Array) : Buffer.concat(parts);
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
		for (const tree of trees.values()) {
			tree.stop.abort();
			treeOver(tree);
		}
		trees.clear();
	};

	/** A tar.pull's call: begin noted for a copy, read answered from the copy where it is held, end lets it go. */
	const pullCall = async <M extends DaemonMethod>(method: M, params: DaemonMethods[M]["params"], options?: { signal?: AbortSignal }): Promise<Result<DaemonMethods[M]["result"]>> => {
		if (method === "tar.pull.begin") {
			const begun = await client.call(method, params, options);
			const { path, only, skipUnreadable } = params as TarPullBeginParams;
			if (!only && !skipUnreadable && begun.ok && !closed && path.startsWith("/") && !cleaned(path).startsWith("/proc/")) {
				trees.set((begun.value as TarPullBeginResult).id, { path: cleaned(path), stop: new AbortController(), turn: Promise.resolve(), begun: 0, k: 0, left: new Uint8Array(), last: false });
			}
			return begun;
		}
		if (method === "tar.pull.end") {
			const { id: pullId } = params as { id: string };
			const tree = trees.get(pullId);
			tree?.stop.abort();
			if (tree) treeOver(tree);
			trees.delete(pullId);
			return client.call(method, params, options);
		}
		const { id: pullId, maxBytes } = params as TarPullReadParams;
		const tree = trees.get(pullId);
		const size = maxBytes ?? MAX_CHUNK_BYTES;
		if (tree === undefined || !Number.isSafeInteger(size) || size < 1 || size > MAX_CHUNK_BYTES) return client.call(method, params, options);
		const read = tree.turn.then(() => (tree.stop.signal.aborted ? undefined : treeRead(pullId, tree, size)));
		tree.turn = read.catch(() => undefined);
		const got = await untilAborted(read, [options?.signal, tree.stop.signal]);
		if (got === undefined) {
			// Nothing of the copy was answered, so the daemon's pull is read from its start.
			if (!options?.signal?.aborted) trees.delete(pullId);
			return client.call(method, params, options);
		}
		if (got === "broke") {
			const ended = fail("invalid", tree.broke as string);
			return tree.again ? fromCopy(ended) : ended;
		}
		const eof = got.length < size;
		if (eof) {
			trees.delete(pullId);
			treeOver(tree);
		}
		return fromCopy(ok({ data: Buffer.from(got.buffer, got.byteOffset, got.byteLength).toString("base64"), eof })) as Result<DaemonMethods[M]["result"]>;
	};

	const reading: ComputerClient = {
		async call<M extends DaemonMethod>(method: M, params: DaemonMethods[M]["params"], options?: { signal?: AbortSignal }): Promise<Result<DaemonMethods[M]["result"]>> {
			if (!closed && (method === "tar.pull.begin" || method === "tar.pull.read" || method === "tar.pull.end")) return pullCall(method, params, options);
			if (method !== "files.read" || closed) {
				// A ping changes no file, so the copies are still theirs.
				if (method !== "ping") letAllGo();
				const answer = await client.call(method, params, options);
				return method === "files.list" && !closed ? byCopies(answer) : answer;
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
