// The synced folder's delta: what changed in a computer's /workspace since the last sync, written to the runner's copy
// of the run's folder (a SyncSink) before the call that changed it answers. It needs no protocol of its own: one
// files.list of the folder (paged, pipelined) against the manifest of the last, then files.read or tar.pull for the
// bytes that changed. Directories, modes and links come from the listing alone, with no bytes.
//
// Known miss: a write that leaves a file's size and mtime both as they were (`touch -d`, `cp -p` onto a file of the same
// size, a pushed file among them) is not seen. A same-size rewrite in the push's own clock tick is: the push gives every
// file PUSHED_MTIME, a time no clock gives a later write, so any write moves it. A same-size rewrite within the same
// millisecond as a sync's listing is too, by the racy rule (git's): a file whose mtime is within 1 s of the newest in its
// listing is pulled again at the first sync at least 1 s later. Bytes read that are the ones last put there (that
// re-read, a touch) are not put again.
//
// One entry that can't be kept never stops the others: a name no sink takes (folderPathProblem), with all under it, and a
// directory the computer's user can't read, which hides what the sink holds under it (files.list lists one without what
// it holds), or an entry that can't be listed and of which the sink holds nothing. Each is left out as what doesn't fit under
// a cap is (fitOf): the rest is saved, nothing is deleted, and the sync fails with it and why (ComputerError.unsaved): the
// caller says the name.
//
// The folder changes while a sync reads it: another call's write moves its temporary file into place, a program removes
// what it made. A file or directory listed and gone by the time it is read is no failure: nothing is written for it, and
// the call that moved or removed it syncs after it, from a listing of its own. Before, one such move failed every call
// sharing the sync, not_found, while their own writes were fine. A sync that found a listed file gone deletes nothing
// (nor writes the meta): the file may be on the sink only under a path the listing no longer has, until a sync lists it
// where it went and puts it there.
//
// A file whose check ran out of its own time at the sink (ComputerError.untilChanged) is not sent again until its size
// or mtime changes: each sync skips it, lands the rest, and fails naming it. While one stands no delete lands, since what
// was deleted may be on the sink only there and in that file; a path whose type changed is still removed first.
//
// What a sync holds is bounded by bytes, never by files: each file's bytes are held under a grant of the process's
// ByteBudget (syncBudget unless given one), a file up to SYNC_WINDOW_BYTES whole, a larger one in pieces handed to the
// sink as they come (SyncSink.putStream) under a grant of SYNC_WINDOW_BYTES. A sink that takes no pieces is handed each
// file whole, under a grant of its size (cut to the budget, so it runs alone).
import { createHash, randomUUID } from "node:crypto";
import { pullTarStream, pushTar } from "./files.js";
import { readFromCopy, tarsAreCopied } from "./hosted/copied-read.js";
import { WORKSPACE } from "./mount.js";
import { type ComputerClient, type FileEntry, type FilesMissedEntry, MAX_CHUNK_BYTES, MAX_LIST_DEPTH, MAX_OUTPUT_BYTES } from "./protocol.js";
import { type ComputerError, type ComputerErrorCode, fail, failAs, ok, type Result, type Unkept } from "./result.js";
import { type ByteBudget, type Release, SYNC_WINDOW_BYTES, syncBudget } from "./sync-budget.js";
import { type TarEntry, tarStream, untarPieces } from "./tar.js";

/** The most entries (files, directories and links) a synced folder holds: over it, a sync fails, kind limit. */
export const SYNC_MAX_ENTRIES = 20_000;
/** The most bytes a synced folder's files hold together: over it, a sync fails, kind limit. */
export const SYNC_MAX_BYTES = 2 * 1024 ** 3;
/** How many pulls (files.read or tar.pull) are in flight at once, and how many puts: computerd's MaxPulls is 8. */
const IN_FLIGHT = 8;
/** How many small files (SMALL_BYTES or less) are put at once, and how many entries are deleted: each is one short request,
 *  so a folder of many small files waits on the sink, not on work, and its time falls with this number. */
const SMALL_IN_FLIGHT = 32;
const SMALL_BYTES = 256 * 1024;
/** The fewest files worth one tar of their directory: a tar takes three requests, a file read on its own takes one. */
const TREE_FILES = 4;
/** Where a tar comes as a downloaded copy: what a file read on its own costs, in bytes such a tar brings in that time, beside
 *  twice its own. Reckoned as 16 files a second on their own against 8 MB a second by a copy, the middle of what hosted
 *  computers do. Where files come fastest and the copy slowest, a tar just worth it by this takes up to about twice as long
 *  as its files on their own. */
const FILE_AS_BYTES = 512 * 1024;
/** What one such tar costs beside its bytes: it is made in the computer, cut and asked for. */
const COPY_AS_BYTES = 4 * 1024 * 1024;
/** A tree of more calls than this is cut into several tars (treesOf), so more than one of its pieces is on its way at once. */
const TREE_CALLS = 16;
/** How many parts of a cut tree are pulled at once: computerd reads them on the computer the run's own programs work on. */
const PARTS_IN_FLIGHT = 4;
/** How many times the calls of the one tar its parts may come to in all: PARTS_IN_FLIGHT of them are out at once. */
const CUT_CALLS = 3;
/** What one file of a directory can end its tar with: what the tar did not reach is read file by file. */
const ENDS_TAR: ReadonlySet<ComputerErrorCode> = new Set(["not_found", "denied", "invalid"]);
/** How often a directory's tar that stopped as a downloaded copy is pulled anew (#pullTree) before its files are read singly. */
const COPIES_AGAIN = 2;
/** A file whose mtime is within this of the newest in its listing may be rewritten unseen in the same millisecond. */
const RACY_MS = 1000;
/** From how many bytes in all the files due their second read are first summed in the computer (#summed): fewer are as soon read. */
const SUMMED_BYTES = 1024 * 1024;
/** A changed file larger than this is looked at once more where a sync may leave those being written (SyncOptions.moving). */
const MOVING_BYTES = 1024 * 1024;
/** The most the sums of one sync may take, a small part of what a run's last sync has; a file with none by then is read
 *  again as any other. */
const SUMS_MS = 3000;
/**
 * The mtime (whole seconds) a push into a synced folder gives each file, in its tar header, which computerd's extraction
 * keeps: 2000-01-01T00:00:00Z. Older than any reading of the computer's clock, so a write after the push, even in its
 * own clock tick, never leaves a file at it, and the newest mtime in a listing that holds such a write is still one of
 * the computer's clock, as the racy rule needs. Not 1970: a zip of the folder can't hold a time before 1980.
 */
const PUSHED_MTIME = 946_684_800;
/** The most entries a sync reads a listing for: over it, it fails and writes nothing, so no listing past it is held. Between
 *  the cap and this, a sync saves what fits under the caps (fitOf). */
export const SYNC_LIST_MAX = 100_000;
const TOO_MANY = `the run's folder holds more than ${SYNC_MAX_ENTRIES} entries, the most a synced folder holds`;
const FILE_MODE = 0o644;
const DIR_MODE = 0o755;

/**
 * The folder's modes and links: what an object store keeps no record of. A mode is listed where it is not the default
 * (0644 for a file, 0755 for a directory); a link by its target, as written, never followed.
 */
export interface FolderMeta {
	modes: Record<string, number>;
	links: Record<string, string>;
}

/**
 * Where the delta lands: the runner's copy of the run's folder. Every path is relative to the folder and passed the
 * relative-path rule (no absolute path, no "." or ".." or empty segment, no backslash, no NUL). Each answers once what
 * it wrote is durable; a failure is retried at the next sync, so each must be idempotent.
 */
export interface SyncSink {
	/** A file's bytes at path, replacing what was there. */
	put(path: string, body: Uint8Array): Promise<Result<void>>;
	/**
	 * A file's bytes at path as they come (`chunks`, `size` of them), replacing what was there, holding at most
	 * SYNC_WINDOW_BYTES of them at once: a file larger than that is handed here, never whole to put, where a sink has it.
	 * Nothing is at path from it until every chunk landed: where `chunks` throws, or the write fails part way, what was
	 * there stays and it answers a failure (or throws).
	 */
	putStream?(path: string, size: number, chunks: AsyncIterable<Uint8Array>): Promise<Result<void>>;
	/** An empty directory at path, which no file under it records. */
	mkdir(path: string): Promise<Result<void>>;
	/** What path held: a file, or a directory's own record. What is under a directory comes first, each on its own. */
	remove(path: string, type: "file" | "dir"): Promise<Result<void>>;
	/** The folder's modes and links, whole, written only when they changed. */
	meta(meta: FolderMeta): Promise<Result<void>>;
}

/** What one sync wrote. */
export interface SyncCounts {
	put: number;
	mkdir: number;
	removed: number;
	meta: boolean;
}

/**
 * An entry of the folder as the manifest knows it; settled: its bytes were read at least RACY_MS after any listing that
 * found it racy; sha256: a file's bytes as last put (none for what baseline() read); stored: the size the sink said it
 * holds, of a file nothing else is known of (adopt).
 */
interface Known {
	type: "file" | "dir" | "symlink";
	size: number;
	mtimeMs: number;
	mode: number;
	target?: string;
	settled: boolean;
	sha256?: string;
	stored?: number;
}

/** A FolderSync's manifest and the meta it last wrote, for another process to go on from (known, resume). */
export interface SyncKnown {
	readonly entries: readonly (readonly [path: string, entry: { readonly type: "file" | "dir" | "symlink"; readonly size: number; readonly mtimeMs: number; readonly mode: number; readonly target?: string; readonly settled?: false }])[];
	readonly meta?: string;
}

/** Why a path in the folder is no relative path a sink takes, in words, or undefined when it is one. */
export function folderPathProblem(path: string): string | undefined {
	if (path === "") return "is empty";
	if (path.includes("\0")) return "holds a NUL";
	if (path.includes("\\")) return "holds a backslash";
	if (path.startsWith("/")) return "is absolute";
	for (const segment of path.split("/")) {
		if (segment === "") return "has an empty segment";
		if (segment === "." || segment === "..") return `has a "${segment}" segment`;
	}
	return undefined;
}

const depthOf = (path: string) => path.split("/").length;
const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const under = (path: string, dir: string) => path.startsWith(`${dir}/`);
/** Each directory above `path`, the nearest first, the synced folder itself not among them. */
const ancestorsOf = (path: string): string[] => {
	const all: string[] = [];
	for (let dir = parentOf(path); dir !== ""; dir = parentOf(dir)) all.push(dir);
	return all;
};
/** Whether `path` is one of `dirs` or under one: its ancestors read against the set, so the cost is its depth. */
const atOrUnder = (path: string, dirs: ReadonlySet<string>): boolean => {
	for (let at = path; at !== ""; at = parentOf(at)) if (dirs.has(at)) return true;
	return false;
};
/** Whether a directory's mode keeps someone from reading it: everybody can read any other. */
const shutsOut = (mode: number): boolean => (mode & 0o555) !== 0o555;
const deepestFirst = (a: string, b: string) => depthOf(b) - depthOf(a) || (a < b ? -1 : 1);

/** At most n at once: acquire() answers once a slot is free, with its release. */
class Slots {
	#free: number;
	#waiting: Array<() => void> = [];
	constructor(n: number) {
		this.#free = n;
	}
	async acquire(): Promise<() => void> {
		if (this.#free > 0) this.#free--;
		else await new Promise<void>((resolve) => this.#waiting.push(resolve));
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const next = this.#waiting.shift();
			if (next) next();
			else this.#free++;
		};
	}
	async run<T>(work: () => Promise<T>): Promise<T> {
		const release = await this.acquire();
		try {
			return await work();
		} finally {
			release();
		}
	}
}

/** What a sync is asked with (FolderSync.sync). */
type SyncOptions = { last?: boolean; unkept?: (unkept: Unkept) => string; signal?: AbortSignal; listed?: (entries: number) => void; taken?: (bytes: number) => void; moved?: () => void; fetched?: () => void; moving?: (files: number, bytes: number) => void };

/** Files not saved, in one sentence: each by its name, quoted where it holds what would break the line. */
function unsavedWords(paths: readonly string[]): string {
	const names = paths.slice(0, 3).map((path) => (/[\p{Cc}\u2028\u2029"]/u.test(path) || path.length > 200 ? JSON.stringify(path.slice(0, 200)) : path));
	const one = paths.length === 1;
	return `${names.join(", ")}${paths.length > names.length ? ` and ${paths.length - names.length} more` : ""} ${one ? "is" : "are"} not saved; files deleted since are kept in the saved copy until ${one ? "it is" : "they are"}`;
}

/** An entry no sync can keep, whatever its size: by its `name`, which no sink takes; a directory the computer's user can't
 *  read (`unreadable`); one that can't be listed for a fault of its own, with nothing of it saved (`unlisted`); one whose
 *  path is longer than the computer's system takes (`too_long`); or, while deletes wait for the others, one standing where the sink holds a `file` or a `folder` with files, of another kind than
 *  it is; `inside`, how many of the listing's entries are under it; `bytes`, what its files hold. */
interface Lost {
	readonly path: string;
	readonly dir: boolean;
	readonly reason: Unkept["named"][number]["reason"];
	inside: number;
	bytes: number;
}

/** Why a directory is left out whose own list did not come (FolderSync.#look). */
type Shut = "unreadable" | "unlisted";

/** How many of the entries no sync can keep a sync answers one by one: the rest are counted. */
const UNKEPT_NAMED = 3;
/** `more`: how many there are that files.list only counted. */
const unkeptOf = (lost: readonly Lost[], more: number): Unkept => ({
	named: lost.slice(0, UNKEPT_NAMED).map(({ path, dir, reason }) => ({ path, dir, reason })),
	count: lost.length + more,
	entries: lost.reduce((sum, { inside }) => sum + 1 + inside, more),
});
/** They are only counted here: a name is a program's own text, for the caller to say (SyncOptions.unkept). */
const unkeptCount = ({ count }: Unkept): string => `${count} ${count === 1 ? "entry" : "entries"} that can't be kept`;

/** A folder's own answer that did not come, so the sync writes nothing: its path is a program's own text too. */
const lookFailed = (code: ComputerErrorCode) => fail(code, `1 folder that was listed with nothing in it could not be looked at (${code})`);

const ROOT_SHUT = "the run's folder itself can't be read by the computer's user, so this save wrote nothing: chmod u+rx it";

/** The topmost part of `path`, relative to the folder, whose name no sink takes: "" for a path that is none in the folder
 *  (absolute, or with an empty, "." or ".." segment), undefined where a sink takes all of it. */
function unkeptAt(path: string): string | undefined {
	if (folderPathProblem(path) === undefined) return undefined;
	const parts = path.split("/");
	if (parts.some((part) => part === "" || part === "." || part === "..")) return "";
	return parts.slice(0, parts.findIndex((part) => folderPathProblem(part) !== undefined) + 1).join("/");
}

/** The topmost entries of `listing` that stand where `manifest` holds a file, or a directory with a file or a link under it,
 *  of another kind. */
function replacingSaved(listing: ReadonlyMap<string, FileEntry>, manifest: ReadonlyMap<string, Known>): Lost[] {
	const retyped = [...listing].filter(([path, entry]) => manifest.has(path) && manifest.get(path)?.type !== entry.type);
	if (retyped.length === 0) return [];
	const holding = new Set([...manifest].filter(([, known]) => known.type !== "dir").flatMap(([path, known]) => (known.type === "file" ? [path, ...ancestorsOf(path)] : ancestorsOf(path))));
	const found = new Map<string, Lost>();
	for (const [path, entry] of retyped) {
		if (holding.has(path)) found.set(path, { path, dir: entry.type === "dir", reason: manifest.get(path)?.type === "dir" ? "folder" : "file", inside: 0, bytes: 0 });
	}
	for (const path of listing.keys()) for (const dir of ancestorsOf(path)) {
		const one = found.get(dir);
		if (one !== undefined) one.inside++;
	}
	return [...found.values()];
}

/** A folder, or files of one (`files`), a sync over a cap left out: by the folder's path ("" the synced folder itself). */
interface LeftOut {
	readonly dir: string;
	readonly files?: true;
	readonly entries: number;
	readonly bytes: number;
}

/** What a sync saves of a listing it can't save whole: `kept`, the entries it saves; `left`, what it leaves out over a cap,
 *  the largest first; `without`, each path left out over a cap; `cut`, the directories something under them was then left
 *  out of. */
interface Fit {
	readonly kept: Map<string, FileEntry>;
	readonly left: readonly LeftOut[];
	readonly without: ReadonlySet<string>;
	readonly cut: ReadonlySet<string>;
}

/**
 * What of `listing` a sync saves where it is over a cap, or was listed beside what no sync can keep (Lost, none of it in
 * `listing`), so what the sink then holds stays under both caps: a later claim holds that folder too. What the sink holds
 * already (`manifest`) stays, also what the computer no longer has, and comes first: a file of it grown past the bytes
 * left keeps its saved version. Then what is new, in units, the smallest first, while the caps
 * have room: a directory of the synced folder is a unit, taken whole or left whole, but where one entry of it holds more
 * than half of its weight, it is taken apart, so a dependency tree inside a project leaves the project's own files saved.
 * By count and size alone, never by a name.
 */
function fitOf(listing: ReadonlyMap<string, FileEntry>, manifest: ReadonlyMap<string, Known>): Fit {
	let entries = SYNC_MAX_ENTRIES - manifest.size;
	let bytes = SYNC_MAX_BYTES;
	const holds = (known: Known) => (known.type === "file" ? Math.max(0, known.stored ?? known.size) : 0);
	for (const known of manifest.values()) bytes -= holds(known);
	const kept = new Map<string, FileEntry>();
	const without = new Set<string>();
	const left: LeftOut[] = [];
	const sizeOf = (entry: FileEntry) => (entry.type === "file" ? entry.size : 0);
	const fit = (): Fit => {
		for (const path of kept.keys()) without.delete(path);
		const cut = new Set<string>();
		for (const path of without) for (let dir = path; !cut.has(dir); dir = parentOf(dir)) {
			cut.add(dir);
			if (dir === "") break;
		}
		return { kept, left: left.sort((a, b) => weight(b) - weight(a)), without, cut };
	};
	const weight = (one: { entries: number; bytes: number }) => Math.max(one.entries / SYNC_MAX_ENTRIES, one.bytes / SYNC_MAX_BYTES);
	// All of it, beside what the sink holds: nothing to choose.
	let [more, moreBytes] = [0, 0];
	for (const [path, entry] of listing) {
		const known = manifest.get(path);
		if (known === undefined) more++;
		moreBytes += sizeOf(entry) - (known === undefined ? 0 : holds(known));
	}
	if (more <= entries && moreBytes <= bytes) {
		for (const [path, entry] of listing) kept.set(path, entry);
		return fit();
	}
	const grown: [string, FileEntry, number][] = [];
	// What is new, by directory: what each holds of its own, and in all.
	interface Dir {
		readonly own: [string, FileEntry][];
		readonly dirs: string[];
		entries: number;
		bytes: number;
	}
	const dirs = new Map<string, Dir>();
	const dirOf = (path: string): Dir => {
		let dir = dirs.get(path);
		if (dir === undefined) {
			dirs.set(path, (dir = { own: [], dirs: [], entries: 0, bytes: 0 }));
			if (path !== "") dirOf(parentOf(path)).dirs.push(path);
		}
		return dir;
	};
	dirOf("");
	for (const [path, entry] of listing) {
		const known = manifest.get(path);
		if (known !== undefined) {
			grown.push([path, entry, sizeOf(entry) - holds(known)]);
			continue;
		}
		// A directory's own entry is its own unit's: it is there for what it holds.
		const at = entry.type === "dir" ? path : parentOf(path);
		dirOf(at).own.push([path, entry]);
		for (let dir = at; ; dir = parentOf(dir)) {
			const one = dirOf(dir);
			one.entries++;
			one.bytes += sizeOf(entry);
			if (dir === "") break;
		}
	}
	const leave = (unit: LeftOut, paths: Iterable<string>) => {
		left.push(unit);
		for (const path of paths) without.add(path);
	};
	for (const [path, entry, more] of grown.sort(([, , a], [, , b]) => a - b)) {
		if (more > bytes) leave({ dir: parentOf(path), files: true, entries: 1, bytes: entry.size }, [path]);
		else {
			bytes -= more;
			kept.set(path, entry);
		}
	}
	type Unit = LeftOut & { readonly whole?: true; readonly own?: readonly [string, FileEntry][] };
	const units: Unit[] = [];
	const files = (dir: string, own: readonly [string, FileEntry][]): Unit => {
		const held = own.filter(([, entry]) => entry.type !== "dir").length;
		return { dir, ...(held > 0 ? { files: true as const } : {}), own, entries: held || own.length, bytes: own.reduce((sum, [, entry]) => sum + sizeOf(entry), 0) };
	};
	const apart = [""];
	for (let path = apart.pop(); path !== undefined; path = apart.pop()) {
		const dir = dirs.get(path) as Dir;
		// The synced folder's own files, and one that holds more than half of its directory, are each one of their own.
		const half = weight(dir) / 2;
		const alone = dir.own.filter(([, entry]) => path === "" || weight({ entries: 1, bytes: sizeOf(entry) }) > half);
		const rest = path === "" ? [] : dir.own.filter((one) => !alone.includes(one));
		if (path !== "" && alone.length === 0 && !dir.dirs.some((one) => weight(dirs.get(one) as Dir) > half)) {
			units.push({ dir: path, whole: true, entries: dir.entries, bytes: dir.bytes });
			continue;
		}
		for (const one of alone) units.push(files(path, [one]));
		if (rest.length > 0) units.push(files(path, rest));
		apart.push(...dir.dirs);
	}
	const under = function* (path: string): Generator<[string, FileEntry]> {
		const next = [path];
		for (let at = next.pop(); at !== undefined; at = next.pop()) {
			const dir = dirs.get(at) as Dir;
			yield* dir.own;
			next.push(...dir.dirs);
		}
	};
	for (const unit of units.sort((a, b) => weight(a) - weight(b) || (a.dir < b.dir ? -1 : 1))) {
		const own = unit.whole ? [...under(unit.dir)] : (unit.own as readonly [string, FileEntry][]);
		// The new directories above it that nothing taken yet needed are entries too.
		const above: [string, FileEntry][] = [];
		for (let dir = parentOf(unit.files ? (own[0] as [string, FileEntry])[0] : unit.dir); dir !== ""; dir = parentOf(dir)) {
			const entry = listing.get(dir);
			if (entry !== undefined && !manifest.has(dir) && !kept.has(dir) && !own.some(([path]) => path === dir)) above.push([dir, entry]);
		}
		if (own.filter(([path]) => !kept.has(path)).length + above.length > entries || unit.bytes > bytes) {
			leave({ dir: unit.dir, ...(unit.files ? { files: true as const } : {}), entries: unit.entries, bytes: unit.bytes }, own.map(([path]) => path));
			continue;
		}
		for (const [path, entry] of [...above, ...own]) {
			if (!kept.has(path)) entries--;
			kept.set(path, entry);
		}
		bytes -= unit.bytes;
	}
	return fit();
}

/** What a sync over a cap left out, in one sentence: folders and numbers, never a file's name, and what to do. */
function leftWords(listed: number, bytes: number, left: readonly LeftOut[]): string {
	const size = (n: number) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GiB` : n >= 1024 ** 2 ? `${Math.round(n / 1024 ** 2)} MiB` : "less than 1 MiB");
	const named = (dir: string) => (/[\p{Cc}\u2028\u2029"]/u.test(dir) || dir.length > 200 ? JSON.stringify(`${dir.slice(0, 200)}/`) : `${dir}/`);
	// Files of one folder left out one by one are told together.
	const byDir = new Map<string, LeftOut>();
	for (const one of left) {
		const key = `${one.files ? "f" : "d"}${one.dir}`;
		const had = byDir.get(key);
		byDir.set(key, had === undefined ? one : { ...one, entries: had.entries + one.entries, bytes: had.bytes + one.bytes });
	}
	const all = [...byDir.values()];
	const shown = all.slice(0, 3).map((one) => {
		const what = one.files ? `${one.entries} ${one.entries === 1 ? "file" : "files"} ${one.dir === "" ? "at the top of the folder" : `in ${named(one.dir)}`}` : named(one.dir);
		return `${what} (${one.files ? "" : `${one.entries} entries, `}${size(one.bytes)})`;
	});
	const over =
		listed > SYNC_MAX_ENTRIES
			? `the run's folder holds ${listed} entries, more than ${SYNC_MAX_ENTRIES}`
			: bytes > SYNC_MAX_BYTES
				? `the run's folder holds ${bytes} bytes, more than ${SYNC_MAX_BYTES}`
				: `with the files deleted since, which the saved copy keeps for now, the run's folder holds more than ${SYNC_MAX_ENTRIES} entries or ${SYNC_MAX_BYTES} bytes`;
	return `${over}, the most a synced folder holds, so this is not saved: ${shown.join(", ")}${all.length > shown.length ? ` and ${all.length - shown.length} more` : ""}. Make it smaller, or keep it outside ${WORKSPACE}; until then files deleted since are kept in the saved copy`;
}

/** The folder's modes and links, from a listing; built by fromEntries, so a path such as `__proto__` is a key like any. */
function metaOf(listing: ReadonlyMap<string, Pick<FileEntry, "type" | "mode" | "target">>): FolderMeta {
	const modes: [string, number][] = [];
	const links: [string, string][] = [];
	for (const [path, entry] of [...listing].sort(([a], [b]) => (a < b ? -1 : 1))) {
		if (entry.type === "symlink") links.push([path, entry.target ?? ""]);
		else if (entry.mode !== (entry.type === "dir" ? DIR_MODE : FILE_MODE)) modes.push([path, entry.mode]);
	}
	return { modes: Object.fromEntries(modes), links: Object.fromEntries(links) };
}

/** How a sync hands a file larger than SYNC_WINDOW_BYTES to a sink that takes pieces (SyncSink.putStream). */
interface Pieces {
	/** Puts the bytes as they come, hashed on the way; the entry advances once the sink answered. */
	put(path: string, size: number, chunks: AsyncIterable<Uint8Array>, entry: FileEntry): Promise<void>;
	/** Whether `path` was last put as `size` bytes of a known hash, so a read can find them unchanged without a put. */
	known(path: string, size: number): boolean;
	/** The bytes read through and hashed: true, and the entry advanced with nothing put, where they are the ones last put. */
	same(path: string, size: number, chunks: AsyncIterable<Uint8Array>, entry: FileEntry): Promise<boolean>;
}

/** The length of a sha256 in hex, and how a record of sha256sum -z begins for a name under "./". */
const SUM_CHARS = 64;
const SUM_RECORD = /^[0-9a-f]{64} [ *]\.\//;
const NO_PATHS: ReadonlySet<string> = new Set();
/** How many entries of a long listing are read in one turn. */
const TURN_ENTRIES = 10_000;
/** A turn of the event loop of its own for the next step of a long listing: one folder's step a turn, whichever folders of
 *  this process are over a cap, so timers and other runs' work come between them. */
let turns: Promise<void> = Promise.resolve();
const ownTurn = (): Promise<void> => (turns = turns.then(() => new Promise<void>((resolve) => void setImmediate(resolve))));
const NONE: AsyncIterable<Uint8Array> = { async *[Symbol.asyncIterator]() {} };
/** A file entry's body as untarPieces gives it. */
const bodyOf = (entry: TarEntry): AsyncIterable<Uint8Array> => entry.chunks ?? NONE;

/** `size` bytes from `chunks` (an untarPieces body, which gives exactly that many), in one buffer of that size. */
async function joined(chunks: AsyncIterable<Uint8Array>, size: number): Promise<Uint8Array> {
	const body = Buffer.allocUnsafeSlow(size);
	let at = 0;
	for await (const chunk of chunks) {
		body.set(chunk, at);
		at += chunk.length;
	}
	return at === size ? body : body.subarray(0, at);
}

/**
 * The directories under `dir` to pull as a tar each in place of its one tar, with the files of `wanted` each holds, or
 * undefined where the one tar is as good. A file in none of them is read on its own. A tar is asked for a piece at a
 * time, and each piece is a call, as its begin and end are: `dir` is cut where the calls of its parts come to at most
 * CUT_CALLS times its own and none of them to more than half of it, so many small directories, many files in one, or a
 * file larger than all beside it stay one tar.
 */
function treesOf(dir: string, wanted: ReadonlyMap<string, FileEntry>): Map<string, Map<string, FileEntry>> | undefined {
	interface Node {
		bytes: number;
		readonly files: string[];
		readonly dirs: Map<string, Node>;
	}
	const node = (): Node => ({ bytes: 0, files: [], dirs: new Map() });
	const root = node();
	for (const [path, entry] of wanted) {
		// A tar's header and padding come with each file.
		const bytes = entry.size + 1024;
		let at = root;
		at.bytes += bytes;
		const names = path.slice(dir.length + 1).split("/");
		for (const name of names.slice(0, -1)) {
			let next = at.dirs.get(name);
			if (next === undefined) at.dirs.set(name, (next = node()));
			next.bytes += bytes;
			at = next;
		}
		at.files.push(path);
	}
	const callsOf = (one: Node) => 2 + Math.ceil(one.bytes / MAX_CHUNK_BYTES);
	const plan = (path: string, one: Node): { readonly calls: number; readonly most: number; readonly trees: readonly string[]; readonly cut: boolean } => {
		const whole = { calls: callsOf(one), most: callsOf(one), trees: [path], cut: false };
		if (whole.calls <= TREE_CALLS) return whole;
		const parts = [...one.dirs].map(([name, under]) => plan(`${path}/${name}`, under));
		// A file on its own is a tar of its own.
		const alone = one.files.map((file) => 2 + Math.ceil(((wanted.get(file) as FileEntry).size + 1024) / MAX_CHUNK_BYTES));
		const calls = [...parts.map((part) => part.calls), ...alone].reduce((sum, some) => sum + some, 0);
		const most = [...parts.map((part) => part.most), ...alone].reduce((largest, some) => Math.max(largest, some), 0);
		return calls <= whole.calls * CUT_CALLS && most * 2 <= whole.calls ? { calls, most, trees: parts.flatMap((part) => part.trees), cut: true } : whole;
	};
	const best = plan(dir, root);
	if (!best.cut) return undefined;
	const trees = new Map<string, Map<string, FileEntry>>(best.trees.map((tree) => [tree, new Map()]));
	for (const [path, entry] of wanted) {
		for (let at = parentOf(path); at.length > dir.length; at = parentOf(at)) {
			const files = trees.get(at);
			if (files === undefined) continue;
			files.set(path, entry);
			break;
		}
	}
	return trees;
}

/**
 * Of `files`, those to read by their directory: by each topmost directory at least TREE_FILES of them are under, where
 * they are half or more of its files and of its bytes, so its tar brings no more to pass over than to keep. One with a
 * file larger than SYNC_WINDOW_BYTES under it, which is read in pieces on its own, or one already `treed`, is none, nor is
 * one something was left out of (`cut`). `copied`: where a tar comes as a downloaded copy, a large file in it is no
 * matter, only how many tars there are, so new directories are read by the topmost one above them that is mostly read.
 *
 * `weighed`, given for copied tars: a directory of which less is read is one too where its tar, with all it brings in vain,
 * costs less than what is under it does otherwise, by the smaller directories worth a tar and the other files singly. So a
 * folder saved while it was filled comes by one tar, and one beside it that is saved whole does not come along. Those that
 * are taken for that alone are noted in it: they are worth a downloaded copy only, never the daemon's own tar.
 */
function mostlyRead(listing: ReadonlyMap<string, FileEntry>, files: readonly [string, FileEntry][], treed: ReadonlySet<string>, cut: ReadonlySet<string>, copied = false, weighed?: Set<string>): Map<string, Map<string, FileEntry>> {
	const byDir = new Map<string, Map<string, FileEntry>>();
	const alone = files.filter(([path]) => !treed.has(path));
	if (alone.length < TREE_FILES) return byDir;
	const read = new Set(alone.map(([path]) => path));
	const held = new Map<string, { files: number; bytes: number; read: number; readBytes: number; apart: boolean }>();
	for (const [path, entry] of listing) {
		if (entry.type !== "file") continue;
		for (let dir = parentOf(path); dir !== ""; dir = parentOf(dir)) {
			let one = held.get(dir);
			if (one === undefined) held.set(dir, (one = { files: 0, bytes: 0, read: 0, readBytes: 0, apart: false }));
			one.files++;
			one.bytes += entry.size;
			if (read.has(path)) {
				one.read++;
				one.readBytes += entry.size;
			}
			if (!copied && (entry.size > SYNC_WINDOW_BYTES || treed.has(path))) one.apart = true;
		}
	}
	const mostly = new Set<string>();
	for (const [dir, one] of held) if (!one.apart && !cut.has(dir) && one.read >= TREE_FILES && one.read * 2 >= one.files && one.readBytes * 2 >= one.bytes) mostly.add(dir);
	const cheaper = new Set<string>();
	if (weighed !== undefined) {
		// What the files read under each directory cost, from the deepest up.
		const cost = new Map<string, number>();
		const add = (dir: string, more: number) => cost.set(dir, (cost.get(dir) ?? 0) + more);
		for (const [path, entry] of alone) add(parentOf(path), FILE_AS_BYTES + 2 * entry.size);
		for (const [dir, one] of [...held].filter(([, { read }]) => read > 0).sort(([a], [b]) => deepestFirst(a, b))) {
			const apart = cost.get(dir) ?? 0;
			const whole = COPY_AS_BYTES + one.bytes;
			if (!mostly.has(dir) && !one.apart && !cut.has(dir) && whole < apart) cheaper.add(dir);
			add(parentOf(dir), mostly.has(dir) || cheaper.has(dir) ? whole : apart);
		}
	}
	for (const [path, entry] of alone) {
		let top: string | undefined;
		for (let dir = parentOf(path); dir !== ""; dir = parentOf(dir)) if (mostly.has(dir) || cheaper.has(dir)) top = dir;
		if (top === undefined) continue;
		if (cheaper.has(top)) weighed?.add(top);
		let wanted = byDir.get(top);
		if (wanted === undefined) byDir.set(top, (wanted = new Map()));
		wanted.set(path, entry);
	}
	return byDir;
}

const knownOf = (entry: FileEntry, settled: boolean): Known => ({
	type: entry.type as Known["type"],
	size: entry.size,
	mtimeMs: entry.mtimeMs,
	mode: entry.mode,
	...(entry.target === undefined ? {} : { target: entry.target }),
	settled,
});

/**
 * One synced folder: the computer's /workspace (root) through its computerd client, and the sink it lands in. baseline()
 * reads what a push left as the manifest; each sync() then writes what changed since. One sync at a time (syncingClient
 * runs one); `now` is the runner's clock, for the racy rule.
 */
export class FolderSync {
	readonly #client: ComputerClient;
	readonly #sink: SyncSink;
	readonly #root: string;
	readonly #now: () => number;
	readonly #budget: ByteBudget;
	#manifest = new Map<string, Known>();
	/** Files found racy, by the runner's time of the listing that found them. */
	#racy = new Map<string, number>();
	/** The meta last written, as JSON; undefined before any. */
	#meta: string | undefined;
	/** Files refused until they change (ComputerError.untilChanged), as they were listed then. */
	#unsaved = new Map<string, { readonly size: number; readonly mtimeMs: number }>();
	/** How many entries the last sync left out, over a cap or as no sync can keep them. */
	#left = 0;
	/** The directories the last sync found empty by a listing of their own, by the mode and time each had then: one is asked
	 *  for again once either moved, as whatever is made in it moves its time. */
	#empty = new Map<string, string>();
	/** Whether the last sync's listing left out what a folder holds, by the look at it since (#look, #goneFrom), or named a
	 *  file that went before its read. */
	#behind = false;
	/** Told each time the sync under way got further (sync's `moved`); one sync at a time, so one is held. */
	#moved: (() => void) | undefined;
	/** Told each file the sync under way read whole out of the computer (sync's `fetched`); held as `#moved` is. */
	#fetched: (() => void) | undefined;
	/** Whether the daemon pages a listing by offset alone: one from before `after` refused it. */
	#byOffset = false;
	/** Whether the last listing came from a connection that reads each tar from a downloaded copy (tarsAreCopied). */
	#copied = false;
	/** Where each page of the last listing of a directory ended: the next one asks for its pages from there, side by side. */
	readonly #marks = new Map<string, readonly string[]>();

	/** `budget`: what the bytes this sync holds are granted from, the process's syncBudget unless given. */
	constructor(client: ComputerClient, sink: SyncSink, { root = WORKSPACE, now = Date.now, budget = syncBudget }: { root?: string; now?: () => number; budget?: ByteBudget } = {}) {
		this.#client = client;
		this.#sink = sink;
		this.#root = root;
		this.#now = now;
		this.#budget = budget;
	}

	/**
	 * Pushes `entries` into the folder as one tar (none: an empty tar), each file at PUSHED_MTIME, then takes the
	 * baseline. A failure names its step ("could not be pushed into the computer: ..." or "pushed into the computer could
	 * not be listed: ..."), its code kept; a source that throws or an abort ends it as any push ends.
	 */
	async push(entries: AsyncIterable<TarEntry> | Iterable<TarEntry>, options: { signal?: AbortSignal } = {}): Promise<Result<void>> {
		const pushed = await this.#pushOne(entries, options);
		if (!pushed.ok) return pushed;
		const listed = await this.baseline(options);
		return listed.ok ? listed : failAs(listed.error, `pushed into the computer could not be listed: ${listed.error.message}`);
	}

	/**
	 * Pushes each of `sources` as a tar of its own, all at once (at most the 8 pushes a connection may have open), ahead
	 * of the push() that takes the baseline. No two may need the same missing directory: push those first. The first that
	 * fails stops the others, through the signal each was made with, and is the answer once every one of them ended.
	 */
	async pushBeside(sources: readonly ((signal: AbortSignal) => AsyncIterable<TarEntry>)[], options: { signal?: AbortSignal } = {}): Promise<Result<void>> {
		const stop = new AbortController();
		const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
		let failed: Result<void> | undefined;
		await Promise.all(
			sources.map(async (source) => {
				const pushed = await this.#pushOne(source(signal), { signal });
				if (pushed.ok) return;
				failed ??= pushed;
				stop.abort();
			}),
		);
		return failed ?? ok(undefined);
	}

	async #pushOne(entries: AsyncIterable<TarEntry> | Iterable<TarEntry>, options: { signal?: AbortSignal }): Promise<Result<void>> {
		const stamped = (async function* () {
			for await (const entry of entries) yield entry.type === "file" ? { ...entry, mtime: PUSHED_MTIME } : entry;
		})();
		const pushed = await pushTar(this.#client, this.#root, tarStream(stamped), options);
		return pushed.ok ? ok(undefined) : failAs(pushed.error, `could not be pushed into the computer: ${pushed.error.message}`);
	}

	/**
	 * The manifest of a folder just pushed from the sink, each file at PUSHED_MTIME (push() does both), read, never
	 * guessed: what it lists is what the sink holds, so nothing is pulled, and a later write moves a file's mtime off the
	 * one it lists. So it fails where the listing says that an entry has a fault of its own: what was pushed there would
	 * count as not saved. An entry whose name no sink takes (the machine's own: a push never brings one) is not in it, and the
	 * next sync names it. Over a cap, it fails, kind limit.
	 */
	async baseline(options: { signal?: AbortSignal } = {}): Promise<Result<void>> {
		const listed = await this.#list(options.signal);
		if (!listed.ok) return listed;
		const { faults } = listed.value;
		if (faults > 0) return fail("invalid", `${faults} ${faults === 1 ? "entry" : "entries"} of the folder just pushed could not be listed`);
		this.#manifest = new Map([...listed.value.listing].map(([path, entry]) => [path, knownOf(entry, true)]));
		this.#racy.clear();
		this.#unsaved.clear();
		this.#meta = JSON.stringify(metaOf(listed.value.listing));
		return ok(undefined);
	}

	/**
	 * The manifest of a folder whose copy in the computer may be newer than the sink's, with no manifest of its own (a
	 * kept computer attached again by a new runner): the sink holds `held` (each path's type, and a file's size), and nothing of the
	 * computer's copy is known, so the next sync() puts every file the computer holds, removes from the sink what it holds
	 * beyond them, and writes the modes and links. `meta`: the modes and links the sink has written of them, so what a sync
	 * over a cap leaves there keeps its own.
	 */
	adopt(held: Iterable<readonly [path: string, type: "file" | "dir", size?: number]>, meta?: FolderMeta): void {
		const modeOf = (path: string, type: "file" | "dir") => (meta === undefined ? -1 : Object.hasOwn(meta.modes, path) ? (meta.modes[path] as number) : type === "dir" ? DIR_MODE : FILE_MODE);
		this.#manifest = new Map([...held].map(([path, type, stored]) => [path, { type, size: -1, mtimeMs: -1, mode: modeOf(path, type), settled: true, ...(stored === undefined ? {} : { stored }) }]));
		for (const [path, target] of Object.entries(meta?.links ?? {})) this.#manifest.set(path, { type: "symlink", size: 0, mtimeMs: -1, mode: 0o777, target, settled: true });
		this.#racy.clear();
		this.#unsaved.clear();
		// Known, and never what a sync writes, so the next one writes them.
		this.#meta = meta === undefined ? undefined : "";
	}

	/** What this sync knows the sink to hold, as the computer listed it then: what resume() goes on from. */
	known(): SyncKnown {
		return {
			entries: [...this.#manifest].map(([path, { type, size, mtimeMs, mode, target, settled }]) => [path, { type, size, mtimeMs, mode, ...(target === undefined ? {} : { target }), ...(settled ? {} : { settled: false as const }) }]),
			...(this.#meta === undefined ? {} : { meta: this.#meta }),
		};
	}

	/** Goes on from `known`, another sync's of the same computer's folder: the next sync() writes what changed since. An
	 *  entry not settled then is read again by it. */
	resume(known: SyncKnown): void {
		this.#manifest = new Map(known.entries.map(([path, entry]) => [path, { ...entry, settled: entry.settled !== false }]));
		this.#unsaved.clear();
		this.#racy = new Map(known.entries.filter(([, entry]) => entry.settled === false).map(([path]) => [path, 0]));
		this.#meta = known.meta;
	}

	/** The sha256 of the file at `path` by the computer's own sha256sum, or undefined where it gave none. */
	async sumOf(path: string, entry: FileEntry, signal?: AbortSignal): Promise<string | undefined> {
		return (await this.#summed([[path, entry]], signal)).get(path);
	}

	/** The folder as the computer lists it now, by path; nothing is written. Over a cap, it fails, kind limit. */
	async listing(options: { signal?: AbortSignal } = {}): Promise<Result<ReadonlyMap<string, FileEntry>>> {
		const listed = await this.#list(options.signal);
		return listed.ok ? ok(listed.value.listing) : listed;
	}

	/**
	 * The folder's modes and links as the computer lists them now, written to the sink whole, and nothing else: for a
	 * folder whose mount keeps them itself (an Archil one), so a later claim that holds it as a synced folder has them. An
	 * entry whose name no sink takes has none recorded: the mount holds it all the same. Over a cap, it
	 * fails, kind limit, and writes nothing.
	 */
	async recordMeta(options: { signal?: AbortSignal } = {}): Promise<Result<void>> {
		const listed = await this.#list(options.signal);
		if (!listed.ok) return listed;
		const meta = metaOf(listed.value.listing);
		const wrote = await this.#sink.meta(meta).catch((error: unknown) => fail("refused", error instanceof Error ? error.message : String(error)));
		if (!wrote.ok) return fail(wrote.error.code, `the folder's modes and links: ${wrote.error.message}`);
		this.#meta = JSON.stringify(meta);
		return ok(undefined);
	}

	/**
	 * What changed since the last sync, written to the sink: removes for paths whose type changed (deepest first), then
	 * puts (a new directory's whole tree as one tar.pull, and one most of whose files are read, mostlyRead; other files by
	 * files.read up to MAX_CHUNK_BYTES, a tar.pull of the file above it), then empty directories, then, once every put has
	 * landed, deletes (deepest first), then the meta when it differs from the last written. An entry of the manifest advances only once its write answered; what failed is
	 * sent again at the next sync, and the sync fails in words naming it. `listed`: told how many entries the computer's
	 * listing gave, once it answered (a step mark's count). `taken`: told the bytes this sync has taken of its
	 * budget (each body's size, at its header, before the body comes; given back for a retry), at each change.
	 * `moved`: told each time the sync got further: a page of the listing came, bytes of a file came, or a write to the
	 * sink landed. A sync that waits, or whose call failed, tells nothing, so a caller can tell one still working from one
	 * that stands still. `fetched`: told once for each file read whole out of the computer, put or not. A file refused until it changes is skipped while it is as it was, and holds back every delete.
	 * `moving`: this sync may leave a file larger than MOVING_BYTES that is being written: one whose size or time, looked at
	 * once more after the listing, is not the listed one. The sink keeps what it held of it, or held where it is now, its
	 * mode too, and nothing is deleted while one is left, as for a file gone when it was read. Files beside it that no tar of
	 * their directory brings then, and that would be read one by one, are left with it where there are many. Told how many
	 * were left and their listed bytes, where any were: the caller syncs again without it, since what is left is not saved and
	 * the answer names none of it.
	 * `unkept`: how the answer's words tell the entries no sync can keep (ComputerError.unsaved): counted alone where absent.
	 * `last`: the folder's last sync. Once everything else landed, each file it skipped is tried once more, alone, in a
	 * sync of its own, the smallest first: a try cut short takes nothing with it but the larger files' tries.
	 * `quiet`: those tries tell `moved` nothing, so a caller that waits while the sync moves waits for them all as for one
	 * stand-still.
	 */
	async sync(options: SyncOptions & { quiet?: boolean } = {}): Promise<Result<SyncCounts>> {
		const stood = options.last ? [...this.#unsaved].sort(([, a], [, b]) => a.size - b.size) : [];
		let synced = await this.#sync(options);
		for (const [path, was] of stood) {
			// Changed, saved or gone since, or refused by the sync above: tried already.
			if (this.#unsaved.get(path) !== was) continue;
			if ((!synced.ok && synced.error.code === "gone") || options.signal?.aborted) break;
			this.#unsaved.delete(path);
			synced = await this.#sync(options.quiet ? { ...options, moved: undefined } : options);
		}
		// What a folder that changed since the listing holds is saved by the next sync. After the last there is none, so it is
		// made here, once.
		const missing = () => options.last === true && this.#behind && (synced.ok || synced.error.unsaved !== undefined);
		if (missing() && !options.signal?.aborted) synced = await this.#sync(options);
		if (missing()) return { ok: false, error: { code: "refused", message: "a folder was still changing at the last save, so files in it may be missing", changing: true } };
		return synced;
	}

	async #sync(options: SyncOptions): Promise<Result<SyncCounts>> {
		const { signal } = options;
		this.#moved = options.moved;
		this.#fetched = options.fetched;
		this.#behind = false;
		const at = this.#now();
		const got = await this.#list(signal, true);
		if (!got.ok) return got;
		const listed = got.value.listing;
		options.listed?.(listed.size);
		const manifest = this.#manifest;
		// The folder itself is no entry of its listing: one listed with nothing in it that held something is looked at too, and
		// at the last sync one that held nothing, so that what is in it is never passed over.
		let rootFilled = false;
		if (listed.size === 0 && got.value.unkept.length === 0 && (manifest.size > 0 || options.last)) {
			const root = await this.#look("", undefined, signal);
			if (!root.ok) return root;
			if (root.value !== "empty" && root.value !== "filled") return fail("denied", ROOT_SHUT);
			rootFilled = root.value === "filled";
		}
		const counts: SyncCounts = { put: 0, mkdir: 0, removed: 0, meta: false };
		const failures: { code: ComputerErrorCode; words: string }[] = [];
		const failed = (code: ComputerErrorCode, words: string) => failures.push({ code, words });
		// Left out, and a failure too: what is saved of it may be old, so it is asked for again, and the computer stays.
		const { again: unheard } = got.value;
		for (const code of new Set(unheard.values())) {
			const count = [...unheard.values()].filter((one) => one === code).length;
			failed(code, `${count} ${count === 1 ? "entry" : "entries"} of which something is saved could not be listed`);
		}

		// One changed or gone since it was refused is no longer skipped.
		const unsaved = this.#unsaved;
		for (const [path, was] of unsaved) {
			const entry = listed.get(path);
			if (entry?.type !== "file" || entry.size !== was.size || entry.mtimeMs !== was.mtimeMs) unsaved.delete(path);
		}
		let refusedNow = false;
		/** `path`, not put: skipped from now where its check had its whole time, else a failure sent again. */
		const missed = (path: string, entry: FileEntry, error: ComputerError): void => {
			if (error.untilChanged !== true) return void failed(error.code, `${path}: ${error.message}`);
			refusedNow = true;
			unsaved.set(path, { size: entry.size, mtimeMs: entry.mtimeMs });
		};

		// A directory listed with nothing under it may be one its user can't read, or one that can't be listed: files.list
		// keeps such a directory but not what it holds. Then what is under it is unknown, a saved file moved into it too, so it
		// is left out, saved before or not. Each is asked for once, whatever its mode, and again once its mode or time changes
		// or while the manifest holds something under it.
		const parents = (entries: Iterable<[string, { type: string }]>) => new Set([...entries].filter(([, entry]) => entry.type !== "symlink").map(([path]) => parentOf(path)));
		const [holdsNow, heldBefore] = [parents(listed), parents(manifest)];
		// Listed with something in it, a link or a name no sink takes included: the listing read it, so it is not looked at.
		const wasRead = new Set([...listed.keys(), ...got.value.unkept.map(({ path }) => path)].map(parentOf));
		const { closed, more: counted } = got.value;
		// The listing reads a directory's mode before what it holds, so where something was saved its word is not taken (#look).
		const emptied = new Map<string, string>();
		const asked: [string, number | undefined][] = [];
		for (const [path, entry] of listed) {
			if (entry.type !== "dir" || wasRead.has(path) || closed.has(path)) continue;
			const now = `${entry.mode} ${entry.mtimeMs}`;
			if (heldBefore.has(path) || this.#empty.get(path) !== now) asked.push([path, heldBefore.has(path) ? undefined : entry.mode]);
			emptied.set(path, now);
		}
		const found = await this.#looked(asked, signal);
		if (!found.ok) return found;
		const leftOut = new Map([...closed, ...found.value.shut]);
		// A folder the listing only counted is one of those found here: it is told by its name, and not counted beside it.
		const more = Math.max(0, counted - found.value.shut.size);
		const unreadable = [...leftOut.keys()];
		// One that holds something by now was listed before that came or while it was shut, and what it holds is not listed:
		// this sync deletes nothing, as where a listed file went before it was read.
		const { filled } = found.value;
		this.#behind = rootFilled || filled.size > 0;
		for (const path of [...unreadable, ...filled]) emptied.delete(path);
		this.#empty = emptied;
		const lost: Lost[] = [...got.value.unkept, ...[...leftOut].map(([path, reason]) => ({ path, dir: true, reason, inside: 0, bytes: 0 }))];
		// Its own entry too, so the sink keeps the mode it was saved with: one shut would shut it for a later claim.
		let readable = unreadable.length === 0 ? listed : new Map(listed);
		for (const path of unreadable) (readable as Map<string, FileEntry>).delete(path);
		// Nor is what is saved deleted to make room for an entry of another kind: that one waits as the deletes do.
		const replacing = lost.length + more === 0 ? [] : replacingSaved(readable, manifest);
		if (replacing.length > 0) {
			lost.push(...replacing);
			const waits = new Set(replacing.map(({ path }) => path));
			readable = new Map([...readable].filter(([path]) => !atOrUnder(path, waits)));
		}

		// Over a cap, or with an entry no sync can keep, what fits is saved and nothing is deleted: what an earlier sync saved
		// stays, there or gone, and so does what is under a directory left out.
		let bytes = 0;
		for (const entry of listed.values()) if (entry.type === "file") bytes += entry.size;
		// A long listing is gone through in steps, with room between them for whatever else this process does.
		const breathe = listed.size > SYNC_MAX_ENTRIES ? ownTurn : undefined;
		await breathe?.();
		const over = listed.size > SYNC_MAX_ENTRIES || bytes > SYNC_MAX_BYTES || lost.length + more > 0 ? fitOf(readable, manifest) : undefined;
		await breathe?.();
		const listing = over?.kept ?? listed;
		// A directory all of whose content is left out holds nothing that would make it on the sink.
		const holdsSaved = over === undefined ? holdsNow : parents(listing);
		// A directory the computer's user can't read ends every archive it lies in, and so does an entry that can't be listed:
		// none is made of it, or of a directory above it, nor any at all where some are only counted. A name no sink takes
		// ends none, and is passed over in one (#pullTree), but where such entries hold more than a
		// window's bytes, which an archive above them would bring for nothing.
		const unread = [...unreadable, ...got.value.unkept.filter(({ reason }) => reason !== "name").map(({ path }) => path)];
		const shut = new Set(counted > 0 ? [...listed].filter(([, entry]) => entry.type === "dir").map(([path]) => path) : unread.flatMap((path) => [path, ...ancestorsOf(path)]));
		const heavy = got.value.unkept.reduce((sum, { bytes }) => sum + bytes, 0) > SYNC_WINDOW_BYTES ? got.value.unkept.flatMap(({ path }) => ancestorsOf(path)) : [];
		/** The directories no archive takes whole, downloaded or not; `cut` below has those over a file being written too. */
		const never = new Set([...(over?.cut ?? NO_PATHS), ...shut, ...heavy]);
		/** Whether a file is listed as another than the one saved, and whether one listed as saved is due its second read. */
		const differs = (path: string, entry: FileEntry) => {
			const known = manifest.get(path);
			return known?.type !== "file" || known.size !== entry.size || known.mtimeMs !== entry.mtimeMs;
		};
		const due = (path: string) => manifest.get(path)?.settled === false && at - (this.#racy.get(path) ?? Number.POSITIVE_INFINITY) >= RACY_MS;

		// What changed: a type that differs is removed first, with what the manifest holds under it.
		// Each test below walks a path's ancestors against a set, never a list of directories against every path: a sync runs
		// on the runner's event loop, and one that scanned each new directory against each changed file held it for seconds
		// on a folder of many new directories (its renewals with it).
		const retyped = [...listing].filter(([path, entry]) => manifest.has(path) && manifest.get(path)?.type !== entry.type).map(([path]) => path);
		// Looked for before anything is removed: where one being written stands in the place of another entry, or under it,
		// the sink keeps that entry until the file is saved.
		const moving = options.moving === undefined ? new Set<string>() : await this.#beingWritten(listing, signal);
		const above = new Set<string>();
		for (const path of moving) for (let dir = parentOf(path); dir !== "" && !above.has(dir); dir = parentOf(dir)) above.add(dir);
		const retypedSet = new Set(retyped.filter((path) => !moving.has(path) && !above.has(path)));
		const early = new Set(retypedSet.size === 0 ? [] : [...manifest.keys()].filter((path) => atOrUnder(path, retypedSet)));
		const removed = [...manifest.keys()].filter((path) => !listing.has(path) && !early.has(path));
		const gone: [string, "file" | "dir"][] = [];
		for (const path of early) {
			const known = manifest.get(path) as Known;
			if (known.type === "symlink") manifest.delete(path);
			else gone.push([path, known.type]);
		}
		await this.#removeAll(gone, counts, failed);
		// A path whose old entry is still there keeps it in the manifest, and nothing is written there or under it, so the
		// next sync removes it again first.
		const stuck = new Set(retyped.filter((path) => manifest.has(path)));
		const open = (path: string) => stuck.size === 0 || !atOrUnder(path, stuck);

		const newDirs = new Set([...listing].filter(([path, entry]) => entry.type === "dir" && manifest.get(path)?.type !== "dir" && open(path)).map(([path]) => path));
		let files: [string, FileEntry][] = [];
		// Those the listing shows as they were saved, due their second read alone.
		let again: [string, FileEntry][] = [];
		for (const [path, entry] of listing) {
			if (entry.type !== "file" || !open(path) || unsaved.has(path) || moving.has(path)) continue;
			if (differs(path, entry)) files.push([path, entry]);
			else if (due(path)) again.push([path, entry]);
		}
		// Few bytes are read with the rest. More are summed in the computer while the rest is read, and only one whose sum is
		// not the one last put, or that has none, is read, after the rest: what is new never waits for what is saved.
		if (again.reduce((sum, [, entry]) => sum + entry.size, 0) < SUMMED_BYTES) {
			files.push(...again);
			again = [];
		}
		const cut: ReadonlySet<string> = above.size > 0 ? new Set([...never, ...above]) : never;
		// A new directory whose parent is no new one is pulled whole, as one tar, where it holds a file: each file is filed
		// under every such directory above it, in the files' order.
		// One something was left out of is never read whole: what of it is saved is read apart.
		const roots = new Set([...newDirs].filter((dir) => !cut.has(dir) && (!newDirs.has(parentOf(dir)) || cut.has(parentOf(dir)))));
		const wantedIn = new Map<string, Map<string, FileEntry>>();
		const treed = new Set<string>();
		// Where each tar comes as a downloaded copy, few large ones are read (mostlyRead), new directories among them. One a
		// file is being written in is among them too: the file comes along and is passed over, as it is no wanted one.
		const copied = this.#copied;
		const apart = copied ? never : cut;
		if (roots.size > 0 && !copied) {
			for (const [path, entry] of files) {
				for (let dir = parentOf(path); dir !== ""; dir = parentOf(dir)) {
					if (!roots.has(dir)) continue;
					let wanted = wantedIn.get(dir);
					if (wanted === undefined) wantedIn.set(dir, (wanted = new Map()));
					wanted.set(path, entry);
					treed.add(path);
				}
			}
		}
		// So is a directory the sink holds where most of what is under it is read anyway (a racy re-read of many files, a
		// folder written anew): one request for each file would cost a round trip each.
		const weighed = copied ? new Set<string>() : undefined;
		for (const [dir, wanted] of mostlyRead(listed, files, treed, apart, copied, weighed)) {
			wantedIn.set(dir, wanted);
			for (const path of wanted.keys()) treed.add(path);
		}
		// What is over one being written is read apart, so no tar brings it: many files there would be as many round trips.
		if (moving.size > 0) {
			// One whose old entry of another kind is gone is read all the same: the sink holds nothing of it.
			const beside = files.filter(([path]) => !treed.has(path) && !retypedSet.has(path) && above.has(parentOf(path)));
			if (beside.length >= TREE_FILES) for (const [path] of beside) moving.add(path);
			files = files.filter(([path]) => !moving.has(path));
			let bytes = 0;
			for (const path of moving) bytes += listing.get(path)?.size ?? 0;
			options.moving?.(moving.size, bytes);
		}
		// One large tree would come a piece at a time: it is cut at its directories, so several come at once.
		const partTrees = new Set<string>();
		const partFiles = new Set<string>();
		for (const [dir, wanted] of copied ? [] : [...wantedIn]) {
			const parts = treesOf(dir, wanted);
			if (parts === undefined) continue;
			wantedIn.delete(dir);
			for (const path of wanted.keys()) {
				treed.delete(path);
				partFiles.add(path);
			}
			for (const [part, files] of parts) {
				wantedIn.set(part, files);
				partTrees.add(part);
				for (const path of files.keys()) treed.add(path);
			}
		}
		const trees = [...wantedIn.keys()];

		// The bytes this sync may still read: each body takes its size before it is held, so a file grown since the listing
		// never makes a sync hold more than SYNC_MAX_BYTES.
		let left = SYNC_MAX_BYTES;
		const take = (bytes: number): boolean => {
			if (bytes > left) return false;
			left -= bytes;
			options.taken?.(SYNC_MAX_BYTES - left);
			return true;
		};
		/** Bytes taken for a body never held after all (a tar that stopped before it), given back before a retry. */
		const giveBack = (bytes: number): void => {
			left += bytes;
			options.taken?.(SYNC_MAX_BYTES - left);
		};
		// The listed files found gone when read: each wrote nothing, and while any did this sync deletes nothing, since a
		// file that went from where it was listed may be where the manifest still has it on the sink and nowhere else yet
		// (moved a to b, listed at b, moved b to c): the next sync, listing it where it is, puts it, then deletes.
		const went: string[] = [];
		// The puts, IN_FLIGHT pulls at once, and IN_FLIGHT puts of a tree's files at once with SMALL_IN_FLIGHT of its small
		// ones beside them; each advances its entry once it answered.
		const pulls = new Slots(IN_FLIGHT);
		const partPulls = new Slots(PARTS_IN_FLIGHT);
		const large = new Slots(IN_FLIGHT);
		const small = new Slots(SMALL_IN_FLIGHT);
		const puts = (size: number): Slots => (size > SMALL_BYTES ? large : small);
		// Settled: read again at least RACY_MS after the listing that found it racy, as it was then. Bytes that are the ones
		// last put there are not put again.
		const landed = (path: string, entry: FileEntry, sha256: string) => {
			const known = manifest.get(path);
			const same = known?.type === "file" && known.size === entry.size && known.mtimeMs === entry.mtimeMs;
			// The bytes have landed, but a change to the saved mode waits for the modes and links below.
			manifest.set(path, { ...knownOf(entry, same && due(path)), mode: known?.mode ?? entry.mode, sha256 });
			this.#racy.delete(path);
			unsaved.delete(path);
		};
		const put = async (path: string, body: Uint8Array, entry: FileEntry) => {
			const sha256 = createHash("sha256").update(body).digest("hex");
			if (manifest.get(path)?.sha256 === sha256) return landed(path, entry, sha256);
			const wrote = await this.#sink.put(path, body).catch((error: unknown) => fail("refused", error instanceof Error ? error.message : String(error)));
			if (!wrote.ok) return missed(path, entry, wrote.error);
			counts.put++;
			this.#moved?.();
			landed(path, entry, sha256);
		};
		// A file in pieces, put as they come and hashed on the way. Where the pull failed part way, its failure is thrown
		// for the pull to sort (gone, over the bytes, or failed), never the sink's words for it.
		const sink = this.#sink;
		const putPieces = async (path: string, size: number, chunks: AsyncIterable<Uint8Array>, entry: FileEntry) => {
			const hash = createHash("sha256");
			let sent = 0;
			let broke: { error: unknown } | undefined;
			const hashed = (async function* () {
				try {
					for await (const chunk of chunks) {
						hash.update(chunk);
						sent += chunk.length;
						yield chunk;
					}
				} catch (error) {
					broke = { error };
					throw error;
				}
			})();
			const wrote = await (sink.putStream as NonNullable<SyncSink["putStream"]>).call(sink, path, size, hashed).catch((error: unknown) => fail("refused", error instanceof Error ? error.message : String(error)));
			if (broke !== undefined) throw broke.error;
			if (!wrote.ok) return missed(path, entry, wrote.error);
			if (sent !== size) return void failed("refused", `${path}: the sink took ${sent} of its ${size} bytes`);
			counts.put++;
			this.#moved?.();
			landed(path, entry, hash.digest("hex"));
		};
		const lastHash = (path: string, size: number): string | undefined => {
			const known = manifest.get(path);
			return known?.type === "file" && known.size === size ? known.sha256 : undefined;
		};
		const pieces: Pieces | undefined =
			this.#sink.putStream === undefined
				? undefined
				: {
						put: putPieces,
						known: (path, size) => lastHash(path, size) !== undefined,
						same: async (path, size, chunks, entry) => {
							const hash = createHash("sha256");
							for await (const chunk of chunks) hash.update(chunk);
							const sha256 = hash.digest("hex");
							if (sha256 !== lastHash(path, size)) return false;
							landed(path, entry, sha256);
							return true;
						},
					};
		const alone = (path: string, entry: FileEntry) => pulls.run(() => this.#pullFile(path, entry, put, pieces, failed, (gone) => void went.push(gone), take, giveBack, signal));
		const tasks: Promise<unknown>[] = [];
		// What a tar that stopped did not reach waits for places of its own, once the tar's place is free.
		// Of a copied one it is read by the directories under it, and only what is in none of them singly: one file that ends
		// every tar it is in costs its own directory, not all beside it.
		const ended = new Set(apart);
		const rest = (dir: string, left: [string, FileEntry][]): Promise<unknown> => {
			for (let at = dir; at !== ""; at = parentOf(at)) ended.add(at);
			const under = copied ? mostlyRead(listed, left, NO_PATHS, ended, true) : new Map<string, Map<string, FileEntry>>();
			const inTree = new Set([...under.values()].flatMap((files) => [...files.keys()]));
			return Promise.all([...[...under].map(([part, files]) => tree(part, files)), ...left.filter(([path]) => !inTree.has(path)).map(([path, entry]) => alone(path, entry))]);
		};
		const tree = (dir: string, wanted: Map<string, FileEntry>): Promise<unknown> => {
			const pull = () => pulls.run(() => this.#pullTree(dir, wanted, puts, put, pieces, failed, (path) => void went.push(path), take, giveBack, signal, weighed?.has(dir)));
			return (partTrees.has(dir) ? partPulls.run(pull) : pull()).then((left) => rest(dir, left));
		};
		for (const dir of trees) tasks.push(tree(dir, wantedIn.get(dir) as Map<string, FileEntry>));
		const single = (path: string, entry: FileEntry) => (partFiles.has(path) ? partPulls.run(() => alone(path, entry)) : alone(path, entry));
		for (const [path, entry] of files) if (!treed.has(path)) tasks.push(single(path, entry));
		const summed = again.length === 0 ? undefined : this.#summed(again, signal);
		await Promise.all(tasks);
		if (summed !== undefined) {
			const sums = await summed;
			const differ = again.filter(([path, entry]) => {
				const sha256 = sums.get(path);
				if (sha256 === undefined || sha256 !== manifest.get(path)?.sha256) return true;
				landed(path, entry, sha256);
				return false;
			});
			const read: Promise<unknown>[] = [];
			const together = mostlyRead(listed, differ, treed, apart, copied, weighed);
			const inTree = new Set<string>();
			for (const [dir, wanted] of together) {
				const parts = copied ? undefined : treesOf(dir, wanted);
				if (parts !== undefined) for (const path of wanted.keys()) partFiles.add(path);
				for (const [part, files] of parts ?? [[dir, wanted] as const]) {
					if (parts !== undefined) partTrees.add(part);
					for (const path of files.keys()) inTree.add(path);
					read.push(tree(part, files));
				}
			}
			for (const [path, entry] of differ) if (!inTree.has(path)) read.push(single(path, entry));
			await Promise.all(read);
		}

		// Directories and links carry no bytes. An empty directory is recorded (new, or emptied since: a file or directory
		// under it in the manifest and none in the listing). A new one advances once something records it: its own mkdir,
		// or a file or directory under it that advanced (deepest first, so a directory's are known before it). A file of a
		// new tree that did not land is read on its own at the next sync, and its directory is new again until then.
		const recorded = new Set([...manifest].filter(([, known]) => known.type !== "symlink").flatMap(([path]) => ancestorsOf(path)));
		for (const [path, entry] of listing) if (entry.type === "symlink" && open(path)) manifest.set(path, knownOf(entry, true));
		const dirs = [...listing].filter(([path, entry]) => entry.type === "dir" && open(path)).sort(([a], [b]) => deepestFirst(a, b));
		for (const [path, entry] of dirs) {
			const isNew = newDirs.has(path);
			let made = false;
			if (!holdsSaved.has(path) && (isNew || (heldBefore.has(path) && !filled.has(path) && unsaved.size === 0 && over === undefined))) {
				const wrote = await this.#sink.mkdir(path).catch((error: unknown) => fail("refused", error instanceof Error ? error.message : String(error)));
				if (!wrote.ok) {
					failed(wrote.error.code, `${path}/: ${wrote.error.message}`);
					continue;
				}
				counts.mkdir++;
				this.#moved?.();
				made = true;
			}
			if (isNew && (made || recorded.has(path))) {
				manifest.set(path, knownOf(entry, true));
				for (const dir of [path, ...ancestorsOf(path)]) recorded.add(dir);
			}
		}

		// What the listing only counted may be something saved: asked for where a saved path is not listed and is none, or
		// under none, that is left out by name. Gone, it is as any other; else it is sent again.
		if (more > 0) {
			const named = new Set(lost.map(({ path }) => path));
			const gone = await this.#goneFrom(removed.filter((path) => !listed.has(path) && !atOrUnder(path, named)), listed, signal);
			if (!gone.ok) failed(gone.error.code, gone.error.message);
			else if (!gone.value) failed("invalid", "something saved is still there and could not be listed");
		}

		if (went.length > 0) this.#behind = true;
		// Deletes, once every put landed, no listed file went before its read, no folder listed empty holds something by now,
		// and no file is skipped: a moved file is never missing from both places.
		let settledListing = failures.length === 0 && went.length === 0 && moving.size === 0 && filled.size === 0 && !rootFilled;
		// Nor where the listing passed over what is there still (#goneFrom).
		if (settledListing && over === undefined && removed.length > 0) {
			const gone = await this.#goneFrom(removed, listing, signal);
			if (!gone.ok) failed(gone.error.code, gone.error.message);
			else if (!gone.value) this.#behind = true;
			settledListing = gone.ok && gone.value;
		}
		if (settledListing && over === undefined) {
			const gone: [string, "file" | "dir"][] = [];
			for (const path of removed) {
				const known = manifest.get(path) as Known;
				if (known.type === "symlink") manifest.delete(path);
				else if (unsaved.size === 0) gone.push([path, known.type]);
			}
			await this.#removeAll(gone, counts, failed);
		}

		// The modes and links last, once everything else landed (the deletes too, read again here), where they differ from
		// the last written. What the sink still holds of a file skipped, or of one whose delete waits, keeps its mode.
		const kept = new Map<string, Pick<FileEntry, "type" | "mode" | "target">>(listing);
		if (unsaved.size > 0 || over !== undefined) {
			for (const path of [...unsaved.keys(), ...removed]) {
				const known = manifest.get(path);
				if (known === undefined) kept.delete(path);
				else kept.set(path, known);
			}
		}
		await breathe?.();
		const meta = metaOf(kept);
		const json = JSON.stringify(meta);
		// With no meta read or written yet (adopt), the modes of what waits are not known: it is written once nothing waits.
		if (settledListing && failures.length === 0 && json !== this.#meta && ((unsaved.size === 0 && over === undefined) || this.#meta !== undefined)) {
			const wrote = await this.#sink.meta(meta).catch((error: unknown) => fail("refused", error instanceof Error ? error.message : String(error)));
			if (wrote.ok) {
				this.#meta = json;
				counts.meta = true;
			} else failed(wrote.error.code, `the folder's modes and links: ${wrote.error.message}`);
		}

		// A chmod alone lands here without a put. A later partial listing takes the mode from the manifest,
		// so keep it in step with the record, including the old mode of a skipped file.
		if (json === this.#meta) {
			for (const [path, entry] of kept) {
				const known = manifest.get(path);
				if (known && known.type === entry.type) known.mode = entry.mode;
			}
		}

		// The racy rule: a file within RACY_MS of the newest listed, not yet read that long after, is pulled again later.
		let newest = 0;
		for (const entry of listing.values()) if (entry.type === "file") newest = Math.max(newest, entry.mtimeMs);
		for (const [path, entry] of listing) {
			const known = manifest.get(path);
			if (entry.type === "file" && entry.mtimeMs >= newest - RACY_MS && known?.settled === false && !this.#racy.has(path)) this.#racy.set(path, at);
		}
		// One left out whose saved version stays is still due its second read once it is listed again.
		for (const path of this.#racy.keys()) if (!listing.has(path) && (over === undefined || !manifest.has(path))) this.#racy.delete(path);

		const paths = [...unsaved.keys()];
		const leftBefore = this.#left;
		// One that is asked for again is said as a failure alone.
		const untold = lost.filter(({ path }) => !unheard.has(path));
		const unkept = untold.length + more === 0 ? undefined : unkeptOf(untold, more);
		this.#left = (over?.without.size ?? 0) + (unkept?.entries ?? 0);
		if (failures.length === 0 && over !== undefined && (over.left.length > 0 || unkept !== undefined)) {
			const overCap = over.left.length > 0;
			const cant = unkept === undefined ? undefined : (options.unkept ?? unkeptCount)(unkept);
			// Said last, after everything that is not saved. Not where a file is still being written, a listed one went before it
			// was read, or a folder listed empty holds something by now: the next sync saves those.
			const end = moving.size === 0 && went.length === 0 && !this.#behind ? ". The rest is saved" : "";
			const words = overCap ? `${leftWords(listed.size, bytes, over.left)}${cant === undefined ? "" : `; not saved: ${cant}`}` : `not saved: ${cant}; until then files deleted since are kept in the saved copy`;
			const links = [...listing.values()].some((entry) => entry.type === "symlink");
			const holding = (path: string) => lost.some((one) => one.path === path || under(path, one.path) || under(one.path, path));
			return {
				ok: false,
				error: {
					code: overCap ? "limit" : "refused",
					message: `${words}${paths.length === 0 ? "" : `; ${unsavedWords(paths)}`}${end}`,
					unsaved: {
						paths,
						left: (path) => over.without.has(path) || over.cut.has(path) || holding(path),
						...(overCap ? { leftEntries: over.without.size } : {}),
						...(unkept === undefined ? {} : { unkept }),
						...(refusedNow || this.#left > leftBefore ? { found: true as const } : {}),
						...(links ? { links: true as const } : {}),
					},
				},
			};
		}
		if (failures.length === 0) {
			if (paths.length === 0) return ok(counts);
			const links = [...listing.values()].some((entry) => entry.type === "symlink");
			return { ok: false, error: { code: "refused", message: unsavedWords(paths), unsaved: { paths, ...(refusedNow ? { found: true as const } : {}), ...(links ? { links: true as const } : {}) } } };
		}
		const [first] = failures as [{ code: ComputerErrorCode; words: string }];
		const shown = failures.slice(0, 3).map(({ words }) => words);
		const words = `${failures.length} of the folder's changes did not land, and are sent again at the next sync: ${shown.join("; ")}${failures.length > shown.length ? "; ..." : ""}${unkept === undefined ? "" : `; not saved: ${unkeptCount(unkept)}`}${paths.length > 0 ? `; ${unsavedWords(paths)}` : ""}`;
		return { ok: false, error: { code: first.code, message: words, unlanded: shown } };
	}

	/** `entries` deleted, SMALL_IN_FLIGHT at once: the files, then the directories a depth at a time, the deepest first. */
	async #removeAll(entries: readonly [string, "file" | "dir"][], counts: SyncCounts, failed: (code: ComputerErrorCode, words: string) => void): Promise<void> {
		const slots = new Slots(SMALL_IN_FLIGHT);
		const levels = new Map<number, [string, "file" | "dir"][]>();
		for (const one of entries) {
			const level = one[1] === "file" ? Number.POSITIVE_INFINITY : depthOf(one[0]);
			const at = levels.get(level);
			if (at === undefined) levels.set(level, [one]);
			else at.push(one);
		}
		for (const level of [...levels.keys()].sort((a, b) => b - a)) {
			await Promise.all((levels.get(level) ?? []).map(([path, type]) => slots.run(() => this.#remove(path, type, counts, failed))));
		}
	}

	async #remove(path: string, type: "file" | "dir", counts: SyncCounts, failed: (code: ComputerErrorCode, words: string) => void): Promise<void> {
		const gone = await this.#sink.remove(path, type).catch((error: unknown) => fail("refused", error instanceof Error ? error.message : String(error)));
		if (!gone.ok) {
			failed(gone.error.code, `${path}${type === "dir" ? "/" : ""}: ${gone.error.message}`);
			return;
		}
		counts.removed++;
		this.#moved?.();
		this.#manifest.delete(path);
	}

	/** The changed files of `listing` larger than MOVING_BYTES whose size or time is no longer the listed one: each is being
	 *  written. One that could not be looked at is not one, and is read as listed; one skipped until it changes is none. */
	async #beingWritten(listing: ReadonlyMap<string, FileEntry>, signal?: AbortSignal): Promise<Set<string>> {
		const slots = new Slots(IN_FLIGHT);
		const looked = await Promise.all(
			[...listing]
				.filter(([path, entry]) => {
					const known = this.#manifest.get(path);
					return entry.type === "file" && entry.size > MOVING_BYTES && !this.#unsaved.has(path) && (known?.type !== "file" || known.size !== entry.size || known.mtimeMs !== entry.mtimeMs);
				})
				.map(([path, entry]) =>
					slots.run(async () => {
						const now = await this.#client.call("files.stat", { path: `${this.#root}/${path}`, follow: false }, signal ? { signal } : {}).catch(() => undefined);
						return now?.ok && now.value.type === "file" && (now.value.size !== entry.size || now.value.mtimeMs !== entry.mtimeMs) ? path : undefined;
					}),
				),
		);
		return new Set(looked.filter((path) => path !== undefined));
	}

	/** Each of `dirs`, listed with nothing under it, looked at on its own (#look): `shut`, the ones the computer's user can't
	 *  read or that can't be listed, and which of the two, so what the listing left out of them is unknown; `filled`, the
	 *  ones that hold something by now. */
	async #looked(dirs: readonly (readonly [string, number | undefined])[], signal?: AbortSignal): Promise<Result<{ readonly shut: ReadonlyMap<string, Shut>; readonly filled: ReadonlySet<string> }>> {
		const slots = new Slots(IN_FLIGHT);
		const looks = await Promise.all(dirs.map(([dir, mode]) => slots.run(() => this.#look(dir, mode, signal))));
		const shut = new Map<string, Shut>();
		const filled = new Set<string>();
		for (const [index, look] of looks.entries()) {
			if (!look.ok) return look;
			const dir = (dirs[index] as readonly [string, number | undefined])[0];
			if (look.value === "filled") filled.add(dir);
			else if (look.value !== "empty") shut.set(dir, look.value);
		}
		return ok({ shut, filled });
	}

	/** Whether `removed`, the saved paths `listing` has no more, are gone. A folder shut while it was listed leaves its last
	 *  names out of a listing that is not empty, so before any is deleted one of them is asked for in each folder that lost
	 *  some: the last in a listing's order, by the bytes of its name. A directory gone whole is asked for once, by its own path;
	 *  one the sink names no entry for (adopt) by a path it held. What was saved under one that a link or a file stands for now
	 *  is gone, whatever the link leads to, and is not asked for. Gone: not_found, or not_dir, or an entry the folder doesn't
	 *  keep (a socket). One that is there, or that is answered `denied`, is not gone; a call that failed any other way is the
	 *  answer. */
	async #goneFrom(removed: readonly string[], listing: ReadonlyMap<string, FileEntry>, signal?: AbortSignal): Promise<Result<boolean>> {
		const going = new Set(removed);
		/** Whether the nearest listed entry above `path` is no directory. */
		const replaced = (path: string) => {
			for (let dir = parentOf(path); dir !== ""; dir = parentOf(dir)) {
				const above = listing.get(dir);
				if (above !== undefined) return above.type !== "dir";
			}
			return false;
		};
		const last = new Map<string, string>();
		for (const path of removed) {
			const dir = parentOf(path);
			if (going.has(dir) || replaced(path)) continue;
			const before = last.get(dir);
			if (before === undefined || Buffer.compare(Buffer.from(before), Buffer.from(path)) < 0) last.set(dir, path);
		}
		const slots = new Slots(IN_FLIGHT);
		const answers = await Promise.all([...last.values()].map((path) => slots.run(() => this.#client.call("files.stat", { path: `${this.#root}/${path}`, follow: false }, signal ? { signal } : {}))));
		let gone = true;
		for (const answer of answers) {
			if (answer.ok ? answer.value.type === "other" : answer.error.code === "not_found" || answer.error.code === "not_dir") continue;
			if (!answer.ok && answer.error.code !== "denied") return fail(answer.error.code, `1 folder that files went from could not be looked at (${answer.error.code})`);
			gone = false;
		}
		return ok(gone);
	}

	/** What `dir` ("" the synced folder itself), listed with nothing under it, is by a files.list of its own: `filled`, it
	 *  holds something a listing keeps; `empty`, nothing, as one gone since the listing (not_found, not_dir); `shut`, the computer's user can't
	 *  read it. That user is answered `denied`, no other code, or, where they may read its names but not enter it, a list
	 *  with nothing in it. So where the list is empty and `mode` (absent: unknown) shuts someone out, a name that is not there
	 *  is asked for in it: `not_found`, it is empty; `denied`, it is shut. A provider that turns the call itself down answers
	 *  denied too, and says nothing of the folder: so between two such answers the computer is asked for the folder's own
	 *  entry, and only where that comes, with a mode that shuts someone out, are they the folder's. Else the denial is the
	 *  answer, as is a call that failed any other way (the computer away, the signal aborted). `unlisted`: its list is answered
	 *  `invalid`, computerd's code for a fault of the directory itself, as often and with its own entry between, whatever its
	 *  mode, and nothing under it is saved. Where something is, that answer is a call that failed. */
	async #look(dir: string, mode: number | undefined, signal?: AbortSignal): Promise<Result<"empty" | "filled" | Shut>> {
		const path = dir === "" ? this.#root : `${this.#root}/${dir}`;
		const options = signal ? { signal } : {};
		const wentSince = (code: ComputerErrorCode) => code === "not_found" || code === "not_dir";
		let ownMode: number | undefined;
		for (let asked = 1; ; asked++) {
			const page = await this.#client.call("files.list", { path, depth: 1, offset: 0 }, options);
			// A socket or a fifo is not the folder's (#list), so one that holds those alone is empty.
			if (page.ok && page.value.entries.some((entry) => entry.type !== "other" && entry.path.startsWith(`${path}/`))) return ok("filled");
			if (page.ok && mode !== undefined && !shutsOut(mode)) return ok("empty");
			const answer = page.ok ? await this.#client.call("files.stat", { path: `${path}/.not-there-${randomUUID()}`, follow: false }, options) : page;
			if (answer.ok) return ok("filled");
			const { code } = answer.error;
			if (wentSince(code)) return ok("empty");
			const unlisted = !page.ok && code === "invalid" && dir !== "" && !this.#holdsUnder(dir);
			if (code !== "denied" && !unlisted) return lookFailed(code);
			if (asked === 2 && unlisted) return ok("unlisted");
			// Denied after an `invalid`: the folder's own only where its mode shuts someone out, as at the first.
			if (asked === 2) return ownMode !== undefined && shutsOut(ownMode) ? ok("unreadable") : lookFailed(code);
			const own = await this.#client.call("files.stat", { path, follow: false }, options);
			if (own.ok ? own.value.type !== "dir" : wentSince(own.error.code)) return ok("empty");
			if (!own.ok || (!unlisted && !shutsOut(own.value.mode))) return lookFailed(code);
			ownMode = own.value.mode;
		}
	}

	/** Whether anything under `dir` is saved, a link too. */
	#holdsUnder(dir: string): boolean {
		for (const path of this.#manifest.keys()) if (under(path, dir)) return true;
		return false;
	}

	/** `chunks` as they come, each one told as the sync getting further. */
	async *#coming(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
		for await (const chunk of chunks) {
			this.#moved?.();
			yield chunk;
		}
	}

	/** Whether the listed `entry`, for which a read answered not_found, is no longer at `at`, never following a link: nothing
	 *  is there, or another file is (a program writes it and renames it away, over and over). */
	async #gone(at: string, entry: FileEntry, signal?: AbortSignal): Promise<boolean> {
		const stat = await this.#client.call("files.stat", { path: at, follow: false }, signal ? { signal } : {}).catch(() => undefined);
		if (stat?.ok) return stat.value.type !== "file" || stat.value.size !== entry.size || stat.value.mtimeMs !== entry.mtimeMs;
		return stat !== undefined && (stat.error.code === "not_found" || stat.error.code === "not_dir");
	}

	/** A grant of `bytes` from the budget, or undefined where the signal aborted while it waited. */
	async #grant(bytes: number, signal?: AbortSignal): Promise<Release | undefined> {
		try {
			return await this.#budget.acquire(bytes, signal);
		} catch {
			return undefined;
		}
	}

	/**
	 * One changed file: one files.read where it was listed at MAX_CHUNK_BYTES or less and reads whole in it, else a
	 * tar.pull of it, whose header gives its size before its bytes come. Each body takes its bytes (`take`) before it is
	 * kept; one that would pass what is left of the sync's bytes fails, kind limit. A body up to SYNC_WINDOW_BYTES is held
	 * whole, under a grant of its size; a larger one goes to the sink in pieces (`pieces`, where the sink takes them) under
	 * a grant of SYNC_WINDOW_BYTES. A file gone when it is read (moved or removed since the listing, as a write's temporary
	 * file is once it is moved into place) is no failure and writes nothing: the manifest keeps what it knew, and the call
	 * that moved it syncs after it, from a listing of its own. A not_found for a file files.stat still finds as it
	 * was listed fails as any read does.
	 */
	async #pullFile(
		path: string,
		entry: FileEntry,
		put: (path: string, body: Uint8Array, entry: FileEntry) => Promise<void>,
		pieces: Pieces | undefined,
		failed: (code: ComputerErrorCode, words: string) => void,
		went: (path: string) => void,
		take: (bytes: number) => boolean,
		giveBack: (bytes: number) => void,
		signal?: AbortSignal,
		recheck = true,
	): Promise<void> {
		const at = `${this.#root}/${path}`;
		const over = `${path}: it grew since the listing past what is left of the ${SYNC_MAX_BYTES} bytes a sync reads`;
		const aborted = () => void failed("aborted", `${path}: the sync was aborted while it waited for memory to read it in`);
		if (entry.size <= MAX_CHUNK_BYTES) {
			// A files.read answers at most MAX_CHUNK_BYTES, whatever the file holds by now.
			const release = await this.#grant(MAX_CHUNK_BYTES, signal);
			if (release === undefined) return aborted();
			try {
				const read = await this.#client.call("files.read", { path: at, offset: 0, length: MAX_CHUNK_BYTES }, signal ? { signal } : {});
				if (!read.ok) return read.error.code === "not_found" && (await this.#gone(at, entry, signal)) ? went(path) : void failed(read.error.code, `${path}: ${read.error.message}`);
				this.#moved?.();
				const body = Buffer.from(read.value.data, "base64");
				// One that grew past a chunk since the listing is read as a tar, below.
				if (read.value.eof || body.length === 0) {
					if (!take(body.length)) return void failed("limit", over);
					this.#fetched?.();
					return await put(path, body, entry);
				}
			} finally {
				release();
			}
		}
		// Granted at its first entry, never while the pull waits to begin: a hosted computer's pulls wait for each other
		// (hosted/download.ts TREE_PULLS), and those under way wait for grants.
		let held = 0;
		let release: Release | undefined;
		const pulled = pullTarStream(this.#client, at, signal ? { signal } : {});
		let body: Uint8Array | undefined;
		let streamed = false;
		/** Read through and found changed since its last put, which needs its bytes again: pulled once more, after. */
		let again: number | undefined;
		let refused = false;
		let stopped = false;
		/** Whether the grant goes on to cover the put of `body`, below. */
		let kept = false;
		const taking = (bytes: number) => take(bytes) || ((refused = true), false);
		try {
			for await (const one of untarPieces(this.#coming(pulled.chunks), { take: taking })) {
				if (one.type !== "file" || body !== undefined || streamed) continue;
				const size = one.size ?? 0;
				const whole = size <= SYNC_WINDOW_BYTES || pieces === undefined;
				// It grew since the listing: what is held of it is granted anew, the grant before let go first.
				const need = whole ? size : SYNC_WINDOW_BYTES;
				if (need > held) {
					release?.();
					held = need;
					release = await this.#grant(need, signal);
					if (release === undefined) {
						stopped = true;
						break;
					}
				}
				if (whole) body = await joined(bodyOf(one), size);
				else {
					streamed = true;
					// Bytes that may be the ones last put (a racy re-read, a touch) are read through first, as a whole body's
					// hash is: the same writes nothing, and changed ones are pulled again for the sink.
					if (recheck && pieces.known(path, size)) {
						if (!(await pieces.same(path, size, bodyOf(one), entry))) again = size;
					} else await pieces.put(path, size, bodyOf(one), entry);
				}
			}
			kept = body !== undefined;
		} catch (error) {
			const done = await pulled.done;
			if (refused) return void failed("limit", over);
			if (!done.ok && done.error.code === "not_found" && (await this.#gone(at, entry, signal))) return went(path);
			return void failed(done.ok ? "refused" : done.error.code, `${path}: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			// Let go before any pull again, which asks a grant of its own.
			if (!kept) release?.();
		}
		if (stopped) return aborted();
		if (again !== undefined) {
			// The bytes read through are given back: the sync counts this file's once.
			giveBack(again);
			return this.#pullFile(path, entry, put, pieces, failed, went, take, giveBack, signal, false);
		}
		if (streamed) return this.#fetched?.();
		if (body === undefined) return void failed("refused", `${path}: its tar held no file`);
		this.#fetched?.();
		try {
			return await put(path, body, entry);
		} finally {
			release?.();
		}
	}

	/**
	 * A directory's tree as one tar.pull: each file of it the listing has (`wanted`) put as it comes, one up to
	 * SYNC_WINDOW_BYTES held whole under a grant of its size while its put is in flight, a larger one handed to the sink
	 * in pieces (`pieces`, where the sink takes them) under a grant of SYNC_WINDOW_BYTES before the tar reads on. Each
	 * entry takes its bytes (`take`) at its header, before they are held; one past what is left of the sync's bytes fails
	 * it, kind limit. A listed file the tar does not hold went since the listing (`went`). Answers the listed files a tar
	 * that stopped did not reach, for the caller to read each on its own. One that stopped as a downloaded copy, which a new
	 * one may bring whole (hosted/copied-read.ts), is pulled again first, COPIES_AGAIN times at most: what was handed to a
	 * put before (`before`) is passed over in the new one. `copiedOnly`: where no copy of it comes, none of it is read, and all
	 * of `wanted` is the caller's (mostlyRead, weighed).
	 */
	async #pullTree(
		dir: string,
		wanted: ReadonlyMap<string, FileEntry>,
		puts: (size: number) => Slots,
		put: (path: string, body: Uint8Array, entry: FileEntry) => Promise<void>,
		pieces: Pieces | undefined,
		failed: (code: ComputerErrorCode, words: string) => void,
		went: (path: string) => void,
		take: (bytes: number) => boolean,
		giveBack: (bytes: number) => void,
		signal?: AbortSignal,
		copiedOnly = false,
		before: ReadonlyMap<string, number> = new Map(),
		copiesAgain = COPIES_AGAIN,
	): Promise<[string, FileEntry][]> {
		const pulled = pullTarStream(this.#client, `${this.#root}/${dir}`, { ...(signal ? { signal } : {}), copiedOnly });
		const writing: Promise<void>[] = [];
		/** The listed files handed to a put, by the bytes each was, and those of `before` this tar has not reached. */
		const taken = new Map(before);
		const unmet = new Map(before);
		/** The bytes this tar's headers took, and those of the bodies handed to a put. */
		let charged = 0;
		let kept = 0;
		let refused = false;
		let stopped = false;
		const taking = (bytes: number) => {
			if (!take(bytes)) return ((refused = true), false);
			charged += bytes;
			return true;
		};
		try {
			for await (const one of untarPieces(this.#coming(pulled.chunks), { take: taking })) {
				const name = one.name.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
				if (one.type !== "file" || name === "") continue;
				const path = `${dir}/${name}`;
				const entry = wanted.get(path);
				const size = one.size ?? 0;
				// Only a file the listing has, of a confined path: one made since is the next sync's. What is passed over is never
				// held, and is no part of what the sync reads of the folder.
				if (entry === undefined || folderPathProblem(path) !== undefined) {
					charged -= size;
					giveBack(size);
					continue;
				}
				if (before.has(path)) {
					unmet.delete(path);
					kept += size;
					continue;
				}
				const whole = size <= SYNC_WINDOW_BYTES || pieces === undefined;
				const release = await this.#grant(whole ? size : SYNC_WINDOW_BYTES, signal);
				if (release === undefined) {
					stopped = true;
					break;
				}
				if (!whole) {
					try {
						await pieces.put(path, size, bodyOf(one), entry);
					} finally {
						release();
					}
					taken.set(path, size);
					this.#fetched?.();
					kept += size;
					continue;
				}
				let body: Uint8Array;
				try {
					body = await joined(bodyOf(one), size);
				} catch (error) {
					release();
					throw error;
				}
				taken.set(path, body.length);
				this.#fetched?.();
				kept += body.length;
				const slot = await puts(body.length).acquire();
				writing.push(
					put(path, body, entry).finally(() => {
						slot();
						release();
					}),
				);
			}
		} catch (error) {
			await Promise.all(writing);
			const done = await pulled.done;
			// One taken only for what it saves (`copiedOnly`) fails nothing where what it brings beside the wanted files is past
			// what may be read: they are read on their own, and one of them that is too large fails there.
			if (refused && !copiedOnly) return failed("limit", `${dir}/: its files grew since the listing past what is left of the ${SYNC_MAX_BYTES} bytes a sync reads`), [];
			// Something under the directory, or the directory itself, went since the listing (computerd's walk stops at a
			// file that goes while it is walked, as a temporary file moved into place does; tar.pull.begin or a
			// tar.pull.read answers not_found), or the computer's user can't read a file of it (denied), or one shrank while
			// it was read (invalid). The tar ended
			// there: the bytes its headers took for bodies never handed to a put are given back, and each listed file it
			// did not reach is the caller's to read on its own, where one gone writes nothing and one unreadable fails alone.
			if (refused || (!done.ok && ENDS_TAR.has(done.error.code))) {
				if (!refused && copiesAgain > 0 && readFromCopy(done)) {
					// The new tar takes the bytes of each file anew, those passed over too.
					giveBack(charged);
					return this.#pullTree(dir, wanted, puts, put, pieces, failed, went, take, giveBack, signal, copiedOnly, taken, copiesAgain - 1);
				}
				giveBack(charged - kept);
				for (const size of unmet.values()) take(size);
				return [...wanted].filter(([path]) => !taken.has(path));
			}
			failed(done.ok ? "refused" : done.error.code, `${dir}/: ${error instanceof Error ? error.message : String(error)}`);
			return [];
		}
		await Promise.all(writing);
		if (stopped) return failed("aborted", `${dir}/: the sync was aborted while it waited for memory to read it in`), [];
		// A file listed but not in the tar was removed or replaced since: the next sync sees what it is now.
		for (const path of wanted.keys()) if (!taken.has(path)) went(path);
		return [];
	}

	/**
	 * The sha256 of each of `files` as the computer's own sha256sum says it, by path: a file it gave none for is not there.
	 * The names go as arguments, never through a shell, each under "./" so none reads as an option or as its input. The
	 * computer's word decides here alone, whether this run's own folder is read once more, and proves nothing else. A
	 * program that is missing, cut, or ran past SUMS_MS gives none, and so does an answer not in its form.
	 */
	async #summed(files: readonly [string, FileEntry][], signal?: AbortSignal): Promise<Map<string, string>> {
		const sums = new Map<string, string>();
		const until = Date.now() + SUMS_MS;
		// A call that never answers ends then too.
		const late = AbortSignal.timeout(SUMS_MS);
		for (let at = 0; at < files.length; ) {
			const names: string[] = [];
			// A name's record in the answer: its sum, two characters, "./", the name and a NUL.
			for (let room = MAX_OUTPUT_BYTES; at < files.length; at++) {
				const path = (files[at] as [string, FileEntry])[0];
				room -= SUM_CHARS + 5 + Buffer.byteLength(path);
				if (room < 0) break;
				names.push(path);
			}
			const timeoutMs = until - Date.now();
			if (names.length === 0 || timeoutMs <= 0 || signal?.aborted) break;
			const ran = await this.#client
				.call("exec.run", { argv: ["sha256sum", "-z", "--", ...names.map((path) => `./${path}`)], cwd: this.#root, timeoutMs }, { signal: signal ? AbortSignal.any([signal, late]) : late })
				.catch(() => undefined);
			// Its exit is 1 where a file could not be read: the others' sums stand.
			if (!ran?.ok || ran.value.timedOut || ran.value.truncated || (ran.value.exitCode !== 0 && ran.value.exitCode !== 1)) break;
			const asked = new Set(names);
			const records = Buffer.from(ran.value.stdout, "base64").toString("utf8").split("\0");
			// What follows the last NUL is no whole record.
			records.pop();
			for (const record of records) {
				const path = record.slice(SUM_CHARS + 4);
				if (SUM_RECORD.test(record) && asked.delete(path)) sums.set(path, record.slice(0, SUM_CHARS));
			}
			if (records.length > 0) this.#moved?.();
		}
		return sums;
	}

	/**
	 * The folder's entries by their path relative to it: files.list from the root, MAX_LIST_DEPTH deep, and
	 * listed again from each directory at the depth limit. A path that is none in the folder fails the sync in words; one
	 * whose name no sink takes is apart in `unkept`, once for all under it, and is listed no deeper; an entry neither file,
	 * directory nor link (a socket, a fifo) is not the folder's. A directory at the depth limit that the computer's user can't
	 * read, or in a sync (`past`) one that can't be listed (#look), is there with nothing under it, as files.list gives one
	 * above the limit, and is one of `closed`. Over a cap, it fails, kind limit. In a sync, what files.list says it missed is
	 * left out too (#leaveMissed), and `more` is how many of those it only counted. `faults`: how many it named with a fault of
	 * their own. `again`: those left out of which something is saved and that the next sync may list, each with its code.
	 */
	async #list(signal?: AbortSignal, past = false): Promise<Result<{ readonly listing: Map<string, FileEntry>; readonly unkept: readonly Lost[]; readonly closed: ReadonlyMap<string, Shut>; readonly more: number; readonly faults: number; readonly again: ReadonlyMap<string, ComputerErrorCode> }>> {
		const listing = new Map<string, FileEntry>();
		const unkept = new Map<string, Lost>();
		const closed = new Map<string, Shut>();
		const missed = new Map<string, FilesMissedEntry>();
		const again = new Map<string, ComputerErrorCode>();
		let [bytes, more] = [0, 0];
		const queue = [this.#root];
		for (let dir = queue.shift(); dir !== undefined; dir = queue.shift()) {
			const base = dir === this.#root ? 0 : depthOf(dir.slice(this.#root.length + 1));
			const pages = await this.#pages(dir, (past ? SYNC_LIST_MAX : SYNC_MAX_ENTRIES) - listing.size, signal);
			if (!pages.ok && dir !== this.#root && (pages.error.code === "denied" || (past && pages.error.code === "invalid" && !this.#holdsUnder(dir.slice(this.#root.length + 1))))) {
				const path = dir.slice(this.#root.length + 1);
				const look = await this.#look(path, undefined, signal);
				if (!look.ok) return look;
				if (look.value === "empty" || look.value === "filled") return lookFailed(pages.error.code);
				closed.set(path, look.value);
				continue;
			}
			if (!pages.ok) return pages;
			let read = 0;
			for (const one of pages.value.missed) missed.set(one.path, one);
			more += pages.value.more;
			for (const entry of pages.value.entries) {
				if (past && read++ % TURN_ENTRIES === 0) await ownTurn();
				const path = entry.path.slice(this.#root.length + 1);
				const top = entry.path.startsWith(`${this.#root}/`) ? unkeptAt(path) : "";
				if (top === "") return fail("refused", `files.list of ${dir} gave ${JSON.stringify(entry.path)}, which is not in ${this.#root}`);
				if (entry.type === "other") continue;
				if (top !== undefined) {
					const known = unkept.get(top);
					const size = entry.type === "file" ? entry.size : 0;
					if (known === undefined) unkept.set(top, { path: top, dir: top !== path || entry.type === "dir", reason: "name", inside: top === path ? 0 : 1, bytes: size });
					else {
						if (top !== path) known.inside++;
						known.bytes += size;
					}
					continue;
				}
				listing.set(path, entry);
				if (entry.type === "file") bytes += entry.size;
				if (entry.type === "dir" && depthOf(path) - base === MAX_LIST_DEPTH) queue.push(entry.path);
			}
		}
		if (bytes > SYNC_MAX_BYTES && !past) return fail("limit", `the run's folder holds ${bytes} bytes, more than ${SYNC_MAX_BYTES}, the most a synced folder holds`);
		if (past && missed.size > 0) {
			const left = this.#leaveMissed([...missed.values()], listing, unkept, closed, again);
			if (!left.ok) return left;
		}
		return ok({ listing, unkept: [...unkept.values()], closed, more, faults: [...missed.values()].filter(({ why }) => why === "fault").length, again });
	}

	/**
	 * Files each entry the listing `missed` with those a sync leaves out: a directory that is listed in `closed`, any other in
	 * `unkept`. One the computer's user may not read is `unreadable`; where they may read a directory's names but not enter
	 * it, every entry in it is denied, and it is the directory that is. One with a fault of its own, or denied beside others, is
	 * `unlisted`, with what was listed of it: nothing half read is taken for the whole. Where something of it is saved, it is
	 * in `again` too, with the code its failure has.
	 */
	#leaveMissed(missed: readonly FilesMissedEntry[], listing: Map<string, FileEntry>, unkept: Map<string, Lost>, closed: Map<string, Shut>, again: Map<string, ComputerErrorCode>): Result<undefined> {
		const filled = new Set([...listing.keys()].map(parentOf));
		for (const { path: at, dir, why } of missed) {
			const path = at.slice(this.#root.length + 1);
			const top = at.startsWith(`${this.#root}/`) ? unkeptAt(path) : "";
			if (top === "") return fail("refused", `files.list missed ${JSON.stringify(at)}, which is not in ${this.#root}`);
			if (top !== undefined) {
				if (!unkept.has(top)) unkept.set(top, { path: top, dir: top !== path || dir, reason: "name", inside: top === path ? 0 : 1, bytes: 0 });
				continue;
			}
			// In a directory that is left out itself: that one is named.
			if (ancestorsOf(path).some((above) => closed.has(above))) continue;
			const entry = listing.get(path);
			// Read by a page asked for apart.
			if (entry !== undefined && entry.type !== "dir") continue;
			if (why === "too_long") {
				unkept.set(path, { path, dir, reason: "too_long", inside: 0, bytes: 0 });
				continue;
			}
			const shut = entry === undefined ? parentOf(path) : path;
			if (why === "denied" && !filled.has(shut)) {
				if (shut === "") return fail("denied", ROOT_SHUT);
				closed.set(shut, "unreadable");
				continue;
			}
			if ((entry === undefined && this.#manifest.has(path)) || this.#holdsUnder(path)) again.set(path, why === "denied" ? "denied" : "invalid");
			if (entry === undefined) unkept.set(path, { path, dir, reason: "unlisted", inside: 0, bytes: 0 });
			else {
				closed.set(path, "unlisted");
				for (const names of [listing, unkept, closed, again]) for (const inside of [...names.keys()]) if (under(inside, path)) names.delete(inside);
			}
		}
		return ok(undefined);
	}

	/**
	 * Every entry files.list gives below dir, MAX_LIST_DEPTH deep, page by page, each asked for after the last entry of the
	 * one before (by the count read so far where the daemon is older than that). The pages after each place the last listing
	 * ended one (#marks) are asked for at the start, IN_FLIGHT at once, and one is read where the listing comes to its
	 * place; where that entry is gone, or others came before it, the listing goes on from its own last entry until it comes
	 * to the next, so what it gives never rests on the last one. More than `room` entries (what the folder's cap leaves)
	 * fails at once, kind limit, so no listing past the cap is held. `missed`: what those pages say they could not read, and
	 * `more`, how many they only counted.
	 */
	async #pages(dir: string, room: number, signal?: AbortSignal): Promise<Result<{ readonly entries: FileEntry[]; readonly missed: readonly FilesMissedEntry[]; readonly more: number }>> {
		const entries: FileEntry[] = [];
		const missed: FilesMissedEntry[] = [];
		let more = 0;
		const marks: string[] = [];
		const slots = new Slots(IN_FLIGHT);
		let over = false;
		const ask = (from: { after?: string; offset?: number }) => this.#client.call("files.list", { path: dir, depth: MAX_LIST_DEPTH, ...from }, signal ? { signal } : {});
		const ahead = new Map((this.#byOffset ? [] : (this.#marks.get(dir) ?? [])).map((after) => [after, slots.run(async () => (over ? undefined : await ask({ after })))]));
		for (const page of ahead.values()) page.catch(() => undefined);
		try {
			for (;;) {
				const last = entries.at(-1);
				let page = (last === undefined ? undefined : await ahead.get(last.path)) ?? (await ask(last === undefined || this.#byOffset ? { offset: entries.length } : { after: last.path }));
				if (!page.ok && page.error.code === "invalid" && last !== undefined && !this.#byOffset) {
					this.#byOffset = true;
					page = await ask({ offset: entries.length });
				}
				this.#copied = tarsAreCopied(page);
				if (!page.ok) return fail(page.error.code, `files.list of ${dir} at ${entries.length}: ${page.error.message}`);
				this.#moved?.();
				// Up to the last place in it another page was asked for from: that page gives what comes after. One that says
				// nothing comes after it is taken whole, and no other is waited for.
				const next = page.value.truncated ? page.value.entries.findLastIndex((entry) => ahead.has(entry.path)) : -1;
				for (const entry of next < 0 ? page.value.entries : page.value.entries.slice(0, next + 1)) entries.push(entry);
				if (entries.length > room) return fail("limit", TOO_MANY);
				missed.push(...(page.value.missed?.entries ?? []));
				more += page.value.missed?.more ?? 0;
				if (next < 0 && !page.value.truncated) {
					this.#marks.set(dir, marks);
					return ok({ entries, missed, more });
				}
				// Each truncated page holds an entry at least, so the room bounds how many pages there are.
				if (page.value.entries.length === 0) return fail("refused", `files.list of ${dir} at ${entries.length} gave a truncated page with no entries`);
				marks.push((entries.at(-1) as FileEntry).path);
			}
		} finally {
			over = true;
		}
	}
}
