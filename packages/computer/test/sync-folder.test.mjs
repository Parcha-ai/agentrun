// The synced folder's delta against a real computerd on this host (sync-folder-cases.mjs): computerd's init in a user
// namespace of its own (unshare -Ur), as root there, over its socket. Skipped, in words, where the host has no
// dist/computerd-linux-<arch> (npm run build:daemon) or refuses a user namespace its capabilities (Ubuntu's AppArmor
// default); docker/sync-folder.docker.test.mjs runs the same cases in a Docker computer. Then the engine's own rules
// against a scripted client: the confinement rule, the caps, and a sink that fails.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it, test } from "node:test";
import { fileURLToPath } from "node:url";
import { DaemonClient, FolderSync, folderPathProblem, SYNC_MAX_BYTES, SYNC_MAX_ENTRIES } from "../dist/index.js";
import { MAX_CHUNK_BYTES } from "../dist/protocol.js";
import { tarOf } from "../dist/tar.js";
import { computerdListening } from "./computerd-listening.mjs";
import { CASES, fakeSink, folderOf } from "./sync-folder-cases.mjs";

const ARCH = { x64: "amd64", arm64: "arm64" }[process.arch];
const DAEMON = fileURLToPath(new URL(`../dist/computerd-linux-${ARCH}`, import.meta.url));
/** A user namespace whose root holds its capabilities there: making a network namespace in it is one use of them. */
const userns = spawnSync("unshare", ["-Ur", "unshare", "-n", "true"]).status === 0;
const skip = !existsSync(DAEMON) ? `needs ${DAEMON}: npm run build:daemon` : !userns ? "needs a user namespace with its capabilities (unshare -Ur), which this host refuses" : false;

// A host that refuses user namespaces (a fork's runner) still skips them, in the words above.
test("in CI on Linux the cases against a real computerd have its program: they are never passed over for want of it", { skip: !process.env.CI || process.platform !== "linux" }, () => assert.ok(existsSync(DAEMON), `no ${DAEMON}`));

describe("the synced folder's delta against computerd in a user namespace", { skip }, () => {
	const dir = mkdtempSync(join(tmpdir(), "computer-sync-folder-"));
	const socket = join(dir, "computerd.sock");
	let init;
	let stream;
	let client;
	let stderr = "";

	before(async () => {
		const deadline = new Date(Date.now() + 10 * 60_000).toISOString();
		// Under umask 077, as init on the exec path runs (hosted/scripts.ts): computerd keeps it.
		init = spawn("sh", ["-c", 'umask 077 && exec "$@"', "sh", "unshare", "-Ur", DAEMON, "init", "--deadline", deadline], { env: { PATH: process.env.PATH, AGENTRUN_COMPUTERD_SOCKET: socket }, stdio: ["ignore", "ignore", "pipe"] });
		init.stderr.on("data", (chunk) => (stderr += chunk));
		await computerdListening(socket, init, () => stderr);
		stream = connect(socket);
		await new Promise((resolve, reject) => stream.once("connect", resolve).once("error", reject));
		client = new DaemonClient({ readable: stream, writable: stream });
	});

	after(async () => {
		stream?.destroy();
		if (init && init.exitCode === null) {
			const ended = new Promise((resolve) => init.once("exit", resolve));
			init.kill("SIGTERM");
			await ended;
		}
		rmSync(dir, { recursive: true, force: true });
	});

	CASES.forEach(({ name, setup, run, pieces }, n) => {
		it(name, async () => run(await folderOf(client, join(dir, "folders"), `case-${n}`, setup, { pieces })));
	});
});

/** The answer of a files.stat of a name that is not there. */
const NOT_THERE = { ok: false, error: { code: "not_found", message: "no such file or directory" } };
/** Whether a call asks for a name no folder holds, as a sync does in one listed with nothing in it. */
const asksInside = (method, params) => method === "files.stat" && /\/\.not-there-[^/]+$/.test(params.path);

/** A client answering files.list from `pages` (offset to a page) and nothing else; `by` "offset", as a daemon from before
 *  `after`, which answers it invalid. */
const listing = (pages, by) => ({
	calls: [],
	async call(method, params) {
		if (method === "files.stat") return NOT_THERE;
		this.calls.push([method, params.offset]);
		if (params.after !== undefined && by === "offset") return { ok: false, error: { code: "invalid", message: 'unknown field "after"' } };
		if (method !== "files.list") return { ok: false, error: { code: "unsupported", message: `${method} is not scripted` } };
		const page = pages(params.offset ?? 0);
		return page === undefined ? { ok: false, error: { code: "invalid", message: `no page at ${params.offset}` } } : { ok: true, value: page };
	},
	close() {},
});
const file = (path, size = 1) => ({ path: `/workspace/${path}`, type: "file", size, mode: 0o644, mtimeMs: 1 });

test("folderPathProblem: a relative path of named segments alone", () => {
	assert.equal(folderPathProblem("a/b.txt"), undefined);
	for (const [path, why] of [
		["", "is empty"],
		["/a", "is absolute"],
		["a//b", "has an empty segment"],
		["a/../b", 'has a ".." segment'],
		["./a", 'has a "." segment'],
		["a\\b", "holds a backslash"],
		["a\0b", "holds a NUL"],
	])
		assert.equal(folderPathProblem(path), why, JSON.stringify(path));
});

test("a listing over the caps fails the sync, kind limit, in words", async () => {
	const over = new FolderSync(listing(() => ({ entries: Array.from({ length: SYNC_MAX_ENTRIES + 1 }, (_, i) => file(`f${i}`)), truncated: false })), fakeSink());
	assert.deepEqual(await over.baseline(), { ok: false, error: { code: "limit", message: `the run's folder holds more than ${SYNC_MAX_ENTRIES} entries, the most a synced folder holds` } });
	const big = new FolderSync(listing(() => ({ entries: [file("a", SYNC_MAX_BYTES), file("b", 1)], truncated: false })), fakeSink());
	assert.deepEqual(await big.baseline(), { ok: false, error: { code: "limit", message: `the run's folder holds ${SYNC_MAX_BYTES + 1} bytes, more than ${SYNC_MAX_BYTES}, the most a synced folder holds` } });
});

/** `all` as a daemon pages it, `size` entries a page: after an entry, or by a count, as asked; `old`, one from before
 *  `after`, which answers it invalid. */
const paging = (all, size, { old = false } = {}) => ({
	calls: [],
	async call(method, { offset, after }) {
		this.calls.push(after === undefined ? offset : after);
		if (after !== undefined && old) return { ok: false, error: { code: "invalid", message: 'unknown field "after"' } };
		const from = after === undefined ? offset : all.findIndex((entry) => entry.path === after) + 1;
		return { ok: true, value: { entries: all.slice(from, from + size), truncated: from + size < all.length } };
	},
	close() {},
});

test("a truncated listing is paged: each page is asked for after the last entry of the one before; an older daemon's by the count read so far", async () => {
	const all = Array.from({ length: 10 }, (_, i) => file(`f${i}`));
	const client = paging(all, 4);
	assert.deepEqual(await new FolderSync(client, fakeSink()).baseline(), { ok: true, value: undefined });
	assert.deepEqual(client.calls, [0, "/workspace/f3", "/workspace/f7"]);
	const older = paging(all, 4, { old: true });
	const sync = new FolderSync(older, fakeSink());
	assert.deepEqual(await sync.baseline(), { ok: true, value: undefined });
	assert.deepEqual(older.calls, [0, "/workspace/f3", 4, 8]);
	// Refused once, it is not asked again.
	older.calls.length = 0;
	assert.equal((await sync.sync()).ok, true);
	assert.deepEqual(older.calls, [0, 4, 8]);
});

/** Entries in the order a daemon walks them, paged `size` at a time as computerd pages: `after` need not be there still. */
const walked = (state, size) => {
	const key = (path) => path.replaceAll("/", "\u0001");
	return {
		calls: [],
		open: 0,
		most: 0,
		async call(method, params) {
			if (method === "files.read") return { ok: true, value: { data: Buffer.from(state.bytes ?? "A").toString("base64"), size: 1, eof: true } };
			if (method === "files.stat") return state.entries.some(({ path }) => path === params.path) ? { ok: true, value: file("there") } : NOT_THERE;
			if (method !== "files.list") return { ok: false, error: { code: "unsupported", message: method } };
			this.calls.push(params.after ?? params.offset);
			this.most = Math.max(this.most, ++this.open);
			const all = [...state.entries].sort((a, b) => (key(a.path) < key(b.path) ? -1 : 1));
			const rest = params.after === undefined ? all.slice(params.offset) : all.filter((entry) => key(entry.path) > key(params.after));
			await new Promise((resolve) => setTimeout(resolve, 5));
			this.open--;
			if (state.fails === params.after && params.after !== undefined) return { ok: false, error: { code: "unreachable", message: "the computer is away" } };
			return { ok: true, value: { entries: rest.slice(0, size), truncated: rest.length > size } };
		},
		close() {},
	};
};

test("a folder listed again: its pages are asked for side by side, from where each ended last, and what changed since is found wherever it stands", async () => {
	const name = (i) => `f${String(i).padStart(3, "0")}`;
	const first = Array.from({ length: 100 }, (_, i) => file(name(i)));
	const state = { entries: first };
	const client = walked(state, 10);
	const sink = fakeSink();
	const sync = new FolderSync(client, sink, { now: () => 10_000 });
	assert.deepEqual(await sync.baseline(), { ok: true, value: undefined });
	assert.deepEqual([client.calls.length, client.most], [10, 1], "the first listing: one page after the other");
	const again = async () => {
		client.calls.length = client.most = 0;
		sink.calls.length = 0;
		const synced = await sync.sync();
		assert.equal(synced.ok, true, JSON.stringify(synced.error));
		return sink.calls.map(([method, path]) => `${method} ${path}`).sort();
	};
	assert.deepEqual(await again(), []);
	assert.deepEqual([client.calls.length, client.most], [10, 9], "the same ten pages: the first, and eight at once of those after it");
	// Each place a page ended (f009, f019, ...) gone; one new before, at and after such a place; one past the last page.
	const ends = Array.from({ length: 9 }, (_, i) => name(10 * i + 9));
	state.entries = first.filter((entry) => !ends.includes(entry.path.slice("/workspace/".length)));
	assert.deepEqual(await again(), ends.map((path) => `remove ${path}`));
	state.entries = [...state.entries, file("a"), file("f009x"), file("f050x"), file("z1"), file("z2")];
	assert.deepEqual(await again(), ["put a", "put f009x", "put f050x", "put z1", "put z2"]);
	// Eleven new ones before the first: every page's place moved.
	const more = Array.from({ length: 11 }, (_, i) => file(`b${String(i).padStart(2, "0")}`));
	state.entries = [...state.entries, ...more];
	assert.deepEqual(await again(), more.map((entry) => `put ${entry.path.slice("/workspace/".length)}`));
	// All but two gone.
	const left = state.entries.slice(40, 42);
	const gone = state.entries.length - 2;
	state.entries = left;
	assert.equal((await again()).length, gone);
	state.entries = first;
	assert.equal((await again()).filter((call) => call.startsWith("put ")).length, 98);
	assert.deepEqual(await again(), []);
});

test("a folder listed again: one of its pages failed fails the sync, and nothing is removed for what it left out", async () => {
	const state = { entries: Array.from({ length: 30 }, (_, i) => file(`f${10 + i}`)) };
	const client = walked(state, 10);
	const sink = fakeSink();
	const sync = new FolderSync(client, sink);
	assert.deepEqual(await sync.baseline(), { ok: true, value: undefined });
	state.fails = "/workspace/f29";
	const synced = await sync.sync();
	assert.deepEqual(synced, { ok: false, error: { code: "unreachable", message: "files.list of /workspace at 20: the computer is away" } });
	assert.deepEqual(sink.calls, []);
	state.fails = undefined;
	assert.deepEqual(await sync.sync(), { ok: true, value: { put: 0, mkdir: 0, removed: 0, meta: false } });
});

test("a folder listed again: a page that says it is the last is taken whole, whatever became of one asked for from a place in it", async () => {
	const state = { entries: Array.from({ length: 30 }, (_, i) => file(`f${10 + i}`)) };
	const client = walked(state, 10);
	const sink = fakeSink();
	const sync = new FolderSync(client, sink);
	assert.deepEqual(await sync.baseline(), { ok: true, value: undefined });
	// f19 ended a page of the first listing.
	state.entries = ["f10", "f19", "f20", "f21"].map((name) => file(name));
	state.fails = "/workspace/f19";
	assert.deepEqual(await sync.sync(), { ok: true, value: { put: 0, mkdir: 0, removed: 26, meta: false } });
	assert.ok(client.calls.includes("/workspace/f19"), "it was asked for");
});

test("a folder listed again: a file rewritten at the same size in the same second is still read again and put", async () => {
	const entries = Array.from({ length: 30 }, (_, i) => ({ ...file(`f${10 + i}`), mtimeMs: 50_000 }));
	const state = { entries: [] };
	const client = walked(state, 10);
	const sink = fakeSink();
	let at = 50_000;
	const sync = new FolderSync(client, sink, { now: () => at });
	assert.deepEqual(await sync.baseline(), { ok: true, value: undefined });
	state.entries = entries;
	const files = async () => {
		const synced = await sync.sync();
		assert.equal(synced.ok, true, JSON.stringify(synced.error));
		return synced.value.put;
	};
	assert.equal(await files(), 30);
	state.bytes = "B";
	at = 51_001;
	assert.equal(await files(), 30, "size and mtime as they were, bytes not");
	at = 60_000;
	assert.equal(await files(), 0);
});

/**
 * A computer scripted by state: `state.entries` is the folder (a whole listing of /workspace), `state.unreadable` the
 * directories a files.list of their own answers denied, as computerd does where it can't read one (its walk keeps the
 * directory, without what it holds); each file's bytes are "A", and a tar.pull is refused while `state.noTar`.
 * `state.gone`: paths the listing names that went since (another call moved or removed them): their files.read,
 * files.stat, files.list and tar.pull.begin answer not_found. `state.unseen`: paths whose files.read and tar.pull.begin
 * answer not_found while their files.stat still finds them. `state.walkStops`: directories whose tar.pull.begin answers
 * not_found, as computerd's walk stops where a file under one goes while it is walked. `state.shut`: files, and the
 * directories that hold them, whose files.read and tar.pull.begin answer denied, as where the computer's user can't read one.
 * `state.shrinks`: directories whose tar ends as computerd's does where a file shrank while it was read into it.
 */
const scripted = (state) => ({
	async call(method, params) {
		const under = params.path?.slice("/workspace/".length);
		if (asksInside(method, params)) return NOT_THERE;
		const notFound = { ok: false, error: { code: "not_found", message: `${params.path}: no such file or directory` } };
		if (state.gone?.includes(under) && ["files.read", "files.stat", "files.list", "tar.pull.begin"].includes(method)) return notFound;
		if (state.unseen?.includes(under) && (method === "files.read" || method === "tar.pull.begin")) return notFound;
		if (state.walkStops?.includes(under) && method === "tar.pull.begin") return notFound;
		if (state.shut?.includes(under) && (method === "files.read" || method === "tar.pull.begin")) return { ok: false, error: { code: "denied", message: `open ${params.path}: permission denied` } };
		if (state.shrinks?.includes(under) && method === "tar.pull.begin") return { ok: false, error: { code: "invalid", message: `${params.path}/log changed while it was read: EOF` } };
		if (method === "files.stat" && state.unreadable?.includes(params.path)) return { ok: true, value: state.entries.find((entry) => entry.path === params.path) };
		if (method === "files.stat" && !state.entries.some(({ path }) => path === params.path)) return notFound;
		if (method === "files.stat") return { ok: true, value: { type: "file", size: 1, mode: 0o644, mtimeMs: 1 } };
		if (method === "files.list" && params.path === "/workspace") return { ok: true, value: { entries: state.entries, truncated: false } };
		if (method === "files.list") {
			if (state.unreadable?.includes(params.path)) return { ok: false, error: { code: "denied", message: `open ${params.path}: permission denied` } };
			return { ok: true, value: { entries: state.entries.filter((entry) => entry.path.startsWith(`${params.path}/`)), truncated: false } };
		}
		if (method === "files.read") return { ok: true, value: { data: Buffer.from("A").toString("base64"), size: 1, eof: true } };
		if (method === "tar.pull.begin" && state.noTar) return { ok: false, error: { code: "unreachable", message: "the computer is away" } };
		return { ok: false, error: { code: "unsupported", message: method } };
	},
	close() {},
});
const dir = (path, mode = 0o755) => ({ path: `/workspace/${path}`, type: "dir", size: 4096, mode, mtimeMs: 1 });
const link = (path, target) => ({ path: `/workspace/${path}`, type: "symlink", size: target.length, mode: 0o777, mtimeMs: 1, target });
/** The sink, whose calls named in `refusing` (a set of "method path") are refused until taken out of it. */
const refusingSink = (refusing) => {
	const sink = fakeSink();
	for (const method of ["put", "mkdir", "remove"]) {
		const real = sink[method];
		sink[method] = async (path, ...rest) => (refusing.has(`${method} ${path}`) ? { ok: false, error: { code: "unreachable", message: "the store is down" } } : real(path, ...rest));
	}
	return sink;
};

test("a directory the computer's user can't read hides what the sink holds under it: that stays, the rest is saved and the sync says so; readable again, it goes on, and an emptied one empties", async () => {
	const state = { entries: [dir("d"), file("d/a"), link("d/l", "a"), dir("e"), file("e/b")] };
	const sink = fakeSink();
	const sync = new FolderSync(scripted(state), sink);
	assert.deepEqual(await sync.baseline(), { ok: true, value: undefined });
	// chmod 000 d: files.list keeps d, without what it holds, and a files.list of d alone is refused. rm e/b: e is empty.
	// A new file beside them is saved; e's delete waits.
	state.entries = [dir("d", 0), dir("e"), file("n")];
	state.unreadable = ["/workspace/d"];
	const shut = await sync.sync();
	assert.deepEqual([shut.ok, shut.error.code, shut.error.message], [false, "refused", keptOut()]);
	assert.deepEqual(shut.error.unsaved.unkept, unkeptOf("unreadable", ["d/"]));
	assert.deepEqual(sink.calls, [["put", "n", "A"]]);
	// Readable again, as it was: e empties, n lands, d is as the sink holds it.
	state.entries = [dir("d"), file("d/a"), link("d/l", "a"), dir("e"), file("n")];
	state.unreadable = [];
	assert.deepEqual(await sync.sync(), { ok: true, value: { put: 0, mkdir: 1, removed: 1, meta: false } });
	assert.deepEqual(sink.calls, [
		["put", "n", "A"],
		["mkdir", "e"],
		["remove", "e/b", "file"],
	]);
});

test("a path whose old entry the sink did not remove keeps it: the next sync removes it again before it writes the new one", async () => {
	const state = { entries: [file("l")] };
	const refusing = new Set(["remove l"]);
	const sink = refusingSink(refusing);
	const sync = new FolderSync(scripted(state), sink);
	assert.deepEqual(await sync.baseline(), { ok: true, value: undefined });
	state.entries = [link("l", "x")];
	assert.deepEqual(await sync.sync(), { ok: false, error: { code: "unreachable", message: "1 of the folder's changes did not land, and are sent again at the next sync: l: the store is down", unlanded: ["l: the store is down"] } });
	assert.deepEqual(sink.calls, []);
	refusing.clear();
	assert.deepEqual(await sync.sync(), { ok: true, value: { put: 0, mkdir: 0, removed: 1, meta: true } });
	assert.deepEqual(sink.calls, [
		["remove", "l", "file"],
		["meta", { modes: {}, links: { l: "x" } }],
	]);
});

test("a new directory none of whose files landed is new again: emptied since, the next sync makes it", async () => {
	const state = { entries: [] };
	const sink = fakeSink();
	const sync = new FolderSync(scripted(state), sink);
	assert.deepEqual(await sync.baseline(), { ok: true, value: undefined });
	state.entries = [dir("d"), file("d/f")];
	state.noTar = true;
	assert.deepEqual(await sync.sync(), { ok: false, error: { code: "unreachable", message: "1 of the folder's changes did not land, and are sent again at the next sync: d/: the computer is away", unlanded: ["d/: the computer is away"] } });
	state.entries = [dir("d")];
	assert.deepEqual(await sync.sync(), { ok: true, value: { put: 0, mkdir: 1, removed: 0, meta: false } });
	assert.deepEqual(sink.calls, [["mkdir", "d"]]);
});

test("a file listed and gone when it is read (another call's temporary file, moved into place since) is no failure and writes nothing, read whole or as a tar; one a read can't find while it is still there fails the sync", async () => {
	const state = { entries: [] };
	const sink = fakeSink();
	const sync = new FolderSync(scripted(state), sink);
	assert.deepEqual(await sync.baseline(), { ok: true, value: undefined });
	state.entries = [file("t"), file("big", MAX_CHUNK_BYTES + 1), file("n")];
	state.gone = ["t", "big"];
	assert.deepEqual(await sync.sync(), { ok: true, value: { put: 1, mkdir: 0, removed: 0, meta: false } });
	assert.deepEqual(sink.calls, [["put", "n", "A"]]);
	// The next listing has neither, and nothing was written for them: nothing to remove.
	state.entries = [file("n")];
	state.gone = [];
	assert.deepEqual(await sync.sync(), { ok: true, value: { put: 0, mkdir: 0, removed: 0, meta: false } });
	assert.deepEqual(sink.calls, [["put", "n", "A"]]);
	// A not_found for a file still there is no file gone: the sync fails, and sends it again at the next.
	state.entries = [file("n"), file("u")];
	state.unseen = ["u"];
	assert.deepEqual(await sync.sync(), { ok: false, error: { code: "not_found", message: "1 of the folder's changes did not land, and are sent again at the next sync: u: /workspace/u: no such file or directory", unlanded: ["u: /workspace/u: no such file or directory"] } });
	state.unseen = [];
	assert.deepEqual(await sync.sync(), { ok: true, value: { put: 1, mkdir: 0, removed: 0, meta: false } });
	assert.deepEqual(sink.calls, [["put", "n", "A"], ["put", "u", "A"]]);
});

/**
 * A computer whose `files` (path to bytes) are read as they are at each call, a file past a chunk as a tar. `before` is
 * told each call first, so another program's writes and renames fall where a test puts them.
 */
const living = (files, before = () => {}) => {
	const pulls = new Map();
	const stat = (path) => ({ path, type: "file", size: files.get(path).length, mode: 0o644, mtimeMs: 1 });
	return {
		calls: [],
		async call(method, params) {
			this.calls.push([method, params.path?.slice("/workspace/".length)]);
			const refused = before(method, params);
			if (refused) return refused;
			if (method === "files.list") return { ok: true, value: { entries: [...files.keys()].sort().map(stat), truncated: false } };
			if (method === "tar.pull.read") return { ok: true, value: { data: pulls.get(params.id).toString("base64"), eof: true } };
			if (method === "tar.pull.end") return { ok: true, value: {} };
			const bytes = files.get(params.path);
			if (bytes === undefined) return { ok: false, error: { code: "not_found", message: `lstat ${params.path}: no such file or directory` } };
			if (method === "files.stat") return { ok: true, value: stat(params.path) };
			if (method === "files.read") return { ok: true, value: { data: bytes.subarray(0, MAX_CHUNK_BYTES).toString("base64"), size: bytes.length, eof: bytes.length <= MAX_CHUNK_BYTES } };
			if (method !== "tar.pull.begin") return { ok: false, error: { code: "unsupported", message: method } };
			pulls.set(params.path, tarOf([{ name: params.path.split("/").at(-1), type: "file", mode: 0o644, body: bytes }]));
			return { ok: true, value: { id: params.path } };
		},
		close() {},
	};
};
/** A sink that holds what it was given, by path. */
const holding = () => {
	const done = { ok: true, value: undefined };
	const held = new Map();
	return { held, put: async (path, body) => (held.set(path, Buffer.from(body)), done), mkdir: async () => done, meta: async () => done, remove: async (path) => (held.delete(path), done) };
};

test("a program that writes a file and renames it away, over and over, while the folder is saved: the save lands, and the file with the lasting name is there byte for byte", async () => {
	for (const size of [40, MAX_CHUNK_BYTES + 40]) {
		const [next, play] = ["/workspace/.git/play-next", "/workspace/.git/play"];
		const files = new Map();
		let round = 0;
		const written = [];
		const write = () => files.set(next, (written[round] = Buffer.alloc(size + round, `${++round} `)));
		const rename = () => files.has(next) && (files.set(play, files.get(next)), files.delete(next));
		// Away at every read of it, and there again at the look after each.
		const client = living(files, (method, params) => {
			if (params.path !== next) return;
			if (method === "files.read" || method === "tar.pull.begin") rename();
			else if (method === "files.stat") write();
		});
		const sink = holding();
		const sync = new FolderSync(client, sink);
		assert.equal((await sync.baseline()).ok, true);
		write();
		rename();
		write();
		const synced = await sync.sync();
		assert.equal(synced.ok, true, `${size}: ${synced.error?.message}`);
		// Whole, as it was at one of the renames: another may have come since its read.
		assert.deepEqual([...sink.held.keys()], [".git/play"]);
		assert.ok(written.some((bytes) => bytes.equals(sink.held.get(".git/play"))));
		// At the last save one more listing is made, and what it still can't read is said, never passed over.
		assert.equal((await sync.sync({ last: true })).error?.changing, true);
		assert.deepEqual(sink.held.has(".git/play-next"), false);
		files.delete(next);
		assert.equal((await sync.sync({ last: true })).ok, true);
		assert.deepEqual([...sink.held], [[".git/play", files.get(play)]]);
	}
});

test("a file that is there as it was listed and that no read finds, one a read is denied, and one whose look after the read fails: each fails the save by name", async () => {
	for (const [code, look] of [["not_found"], ["denied"], ["unreachable"], ["not_found", "denied"]]) {
		const files = new Map();
		const client = living(files, (method, params) => {
			if (params.path !== "/workspace/u") return;
			if (method === "files.read") return { ok: false, error: { code, message: "no" } };
			if (method === "files.stat" && look) return { ok: false, error: { code: look, message: "no look" } };
		});
		const sink = holding();
		const sync = new FolderSync(client, sink);
		assert.equal((await sync.baseline()).ok, true);
		files.set("/workspace/u", Buffer.from("u")).set("/workspace/v", Buffer.from("v"));
		assert.deepEqual(await sync.sync(), { ok: false, error: { code, message: "1 of the folder's changes did not land, and are sent again at the next sync: u: no", unlanded: ["u: no"] } });
		assert.deepEqual([...sink.held.keys()], ["v"]);
	}
});

test("a saved file replaced by a rename while the folder is saved, away when it is read: the copy keeps its old bytes after that save, and has the new ones after the next", async () => {
	for (const back of [false, true]) {
		const files = new Map([["/workspace/f", Buffer.from("old")]]);
		const sink = holding();
		let away = false;
		const client = living(files, (method, params) => {
			if (!away || params.path !== "/workspace/f") return;
			if (method === "files.read") files.delete("/workspace/f");
			if (method === "files.stat" && back) files.set("/workspace/f", Buffer.from("newest"));
		});
		const sync = new FolderSync(client, sink);
		assert.equal((await sync.sync()).ok, true);
		files.set("/workspace/f", Buffer.from("newer"));
		away = true;
		assert.equal((await sync.sync()).ok, true);
		// The computer may be lost here.
		assert.deepEqual([...sink.held], [["f", Buffer.from("old")]]);
		away = false;
		files.set("/workspace/f", Buffer.from("newest"));
		assert.equal((await sync.sync()).ok, true);
		assert.deepEqual([...sink.held], [["f", Buffer.from("newest")]]);
	}
});

test("a saved file deleted between the listing and its read stays in the copy after that save, and is gone from it after the next listing without it; at the last save that listing is made at once", async () => {
	for (const last of [false, true]) {
		const files = new Map([["/workspace/f", Buffer.from("old")], ["/workspace/g", Buffer.from("g")]]);
		const sink = holding();
		const client = living(files, (method, params) => {
			if (method === "files.read" && params.path === "/workspace/f" && sink.held.has("f")) files.delete("/workspace/f");
		});
		const sync = new FolderSync(client, sink);
		assert.equal((await sync.sync()).ok, true);
		files.set("/workspace/f", Buffer.from("newer"));
		assert.equal((await sync.sync(last ? { last } : {})).ok, true);
		assert.deepEqual([...sink.held.keys()].sort(), last ? ["g"] : ["f", "g"]);
		assert.equal((await sync.sync()).ok, true);
		assert.deepEqual([...sink.held.keys()], ["g"]);
	}
});

test("a new directory whose tar stops where a file under it went since the listing: each listed file is read on its own, the gone one writing nothing", async () => {
	const state = { entries: [] };
	const sink = fakeSink();
	const sync = new FolderSync(scripted(state), sink);
	assert.deepEqual(await sync.baseline(), { ok: true, value: undefined });
	state.entries = [dir("d"), file("d/a"), file("d/t")];
	state.walkStops = ["d"];
	state.gone = ["d/t"];
	assert.deepEqual(await sync.sync(), { ok: true, value: { put: 1, mkdir: 0, removed: 0, meta: false } });
	assert.deepEqual(sink.calls, [["put", "d/a", "A"]]);
});

test("a directory read as one tar where one of its files can't be read: that one alone fails, and those beside it land", async () => {
	const names = ["a", "b", "c", "d", "e"].map((name) => `d/${name}`);
	const state = { entries: [dir("d"), ...names.map((name) => file(name))] };
	const sink = fakeSink();
	const sync = new FolderSync(scripted(state), sink);
	assert.deepEqual(await sync.baseline(), { ok: true, value: undefined });
	state.entries = [dir("d"), ...names.map((name) => ({ ...file(name), mtimeMs: 2 }))];
	state.shut = ["d", "d/c"];
	assert.deepEqual(await sync.sync(), { ok: false, error: { code: "denied", message: "1 of the folder's changes did not land, and are sent again at the next sync: d/c: open /workspace/d/c: permission denied", unlanded: ["d/c: open /workspace/d/c: permission denied"] } });
	assert.deepEqual(sink.calls, ["d/a", "d/b", "d/d", "d/e"].map((path) => ["put", path, "A"]));
});

test("a directory whose tar ends where one of its files shrank while it was read: every file is read on its own, and all land", async () => {
	const names = ["a", "b", "c", "log"].map((name) => `d/${name}`);
	const state = { entries: [] };
	const sink = fakeSink();
	const sync = new FolderSync(scripted(state), sink);
	assert.deepEqual(await sync.baseline(), { ok: true, value: undefined });
	state.entries = [dir("d"), ...names.map((name) => file(name))];
	state.shrinks = ["d"];
	assert.equal((await sync.sync()).ok, true);
	assert.deepEqual(sink.calls, names.map((path) => ["put", path, "A"]));
});

test("directories whose tars stop at their first file: their files are read side by side, not one after the other, and all land; a file that can't be read fails alone", { timeout: 10_000 }, async () => {
	for (const [dirs, why] of [[1, "walkStops"], [1, "shut"], [9, "walkStops"], [9, "shut"]]) {
		const names = Array.from({ length: dirs }, (_, d) => Array.from({ length: 13 }, (_, i) => `d${d}/f${i}`));
		const state = { entries: [] };
		const sink = fakeSink();
		const client = scripted(state);
		let reading = 0;
		let most = 0;
		const held = {
			async call(method, params) {
				if (method !== "files.read") return client.call(method, params);
				most = Math.max(most, ++reading);
				await new Promise((resolve) => setImmediate(resolve));
				reading--;
				return client.call(method, params);
			},
			close() {},
		};
		const sync = new FolderSync(held, sink);
		assert.deepEqual(await sync.baseline(), { ok: true, value: undefined });
		state.entries = names.flatMap((files, d) => [dir(`d${d}`), ...files.map((name) => file(name))]);
		state[why] = names.flatMap((files, d) => (why === "shut" ? [`d${d}`, files[0]] : [`d${d}`]));
		const synced = await sync.sync();
		assert.equal(synced.ok, why !== "shut", JSON.stringify(synced));
		if (!synced.ok) assert.match(synced.error.message, new RegExp(`^${dirs} of the folder's changes did not land`));
		assert.deepEqual(sink.calls.map(([, path]) => path).sort(), names.flatMap((files) => (why === "shut" ? files.slice(1) : files)).sort());
		assert.equal(most, 8, `${dirs} ${why}: eight reads under way at once, and no more`);
	}
});

test("a file moved twice around a sync (a to b, listed, then b to c before its read) keeps its old copy: no delete lands in a sync that found a listed file gone, until one that lands where it went", async () => {
	const state = { entries: [file("a")] };
	const sink = fakeSink();
	const sync = new FolderSync(scripted(state), sink);
	assert.deepEqual(await sync.baseline(), { ok: true, value: undefined });
	state.entries = [file("b")];
	state.gone = ["b"];
	assert.deepEqual(await sync.sync(), { ok: true, value: { put: 0, mkdir: 0, removed: 0, meta: false } });
	assert.deepEqual(sink.calls, []);
	state.entries = [file("c")];
	state.gone = [];
	assert.deepEqual(await sync.sync(), { ok: true, value: { put: 1, mkdir: 0, removed: 1, meta: false } });
	assert.deepEqual(sink.calls, [["put", "c", "A"], ["remove", "a", "file"]]);
});

test("a delete the sink refuses holds the meta too: a file still on the sink keeps the mode it was recorded with until its delete lands", async () => {
	const state = { entries: [{ ...file("a"), mode: 0o600 }] };
	const refusing = new Set(["remove a"]);
	const sink = refusingSink(refusing);
	const sync = new FolderSync(scripted(state), sink);
	assert.deepEqual(await sync.baseline(), { ok: true, value: undefined });
	state.entries = [];
	assert.deepEqual(await sync.sync(), { ok: false, error: { code: "unreachable", message: "1 of the folder's changes did not land, and are sent again at the next sync: a: the store is down", unlanded: ["a: the store is down"] } });
	assert.deepEqual(sink.calls, []);
	refusing.clear();
	assert.deepEqual(await sync.sync(), { ok: true, value: { put: 0, mkdir: 0, removed: 1, meta: true } });
	assert.deepEqual(sink.calls, [["remove", "a", "file"], ["meta", { modes: {}, links: {} }]]);
});

test("a new directory's tar that stops past a header (tar.pull.read not_found) gives back what that header took: the files read on their own after it fit the sync's bytes", async () => {
	let listed = [];
	const client = {
		async call(method, params) {
			if (method === "files.list" && params.path === "/workspace") return { ok: true, value: { entries: listed, truncated: false } };
			if (method === "files.list") return { ok: true, value: { entries: listed.filter((entry) => entry.path.startsWith(`${params.path}/`)), truncated: false } };
			// d's tar: x's header, grown to every byte a sync reads, then the walk stops at a file that went.
			if (method === "tar.pull.begin" && params.path === "/workspace/d") return { ok: true, value: { id: "t" } };
			if (method === "tar.pull.read") return (client.reads = (client.reads ?? 0) + 1) === 1 ? { ok: true, value: { data: fileHeader("./x", SYNC_MAX_BYTES).toString("base64"), eof: false } } : { ok: false, error: { code: "not_found", message: "lstat /workspace/d/t: no such file or directory" } };
			if (method === "tar.pull.end") return { ok: true, value: {} };
			// x is gone by its own read; s reads whole.
			if ((method === "tar.pull.begin" || method === "files.stat") && params.path === "/workspace/d/x") return { ok: false, error: { code: "not_found", message: "no such file" } };
			if (method === "files.read" && params.path === "/workspace/d/s") return { ok: true, value: { data: Buffer.from("A").toString("base64"), size: 1, eof: true } };
			return { ok: false, error: { code: "unsupported", message: method } };
		},
		close() {},
	};
	const sink = fakeSink();
	const sync = new FolderSync(client, sink);
	assert.deepEqual(await sync.baseline(), { ok: true, value: undefined });
	listed = [dir("d"), file("d/x", SYNC_MAX_BYTES - 1), file("d/s", 1)];
	assert.deepEqual(await sync.sync(), { ok: true, value: { put: 1, mkdir: 0, removed: 0, meta: false } });
	assert.deepEqual(sink.calls, [["put", "d/s", "A"]]);
});

test("a directory gone since the listing (its own files.list says not_found) is not one the computer's user can't read: the sync goes on", async () => {
	const state = { entries: [dir("d"), file("d/a")] };
	const sink = fakeSink();
	const sync = new FolderSync(scripted(state), sink);
	assert.deepEqual(await sync.baseline(), { ok: true, value: undefined });
	// rm -r d, while the listing still had d, emptied.
	state.entries = [dir("d")];
	state.gone = ["d"];
	assert.deepEqual(await sync.sync(), { ok: true, value: { put: 0, mkdir: 1, removed: 1, meta: false } });
	state.entries = [];
	assert.deepEqual(await sync.sync(), { ok: true, value: { put: 0, mkdir: 0, removed: 1, meta: false } });
	assert.deepEqual(sink.calls, [["mkdir", "d"], ["remove", "d/a", "file"], ["remove", "d", "dir"]]);
});

test("a sync of many new directories files each changed file under its tree by its own path: never every directory against every file", async () => {
	// 3000 new directories of 5 files each (18,000 entries, under the cap), none read (the client answers files.list alone):
	// the sync's own work is what is counted. Matched each against each, its path tests ran about 90 million times, on the
	// runner's event loop, where they held the claims' renewals for seconds.
	const entries = [];
	for (let d = 0; d < 3000; d++) {
		entries.push(dir(`d${d}`));
		for (let f = 0; f < 5; f++) entries.push(file(`d${d}/f${f}`));
	}
	const sync = new FolderSync(listing(() => ({ entries, truncated: false })), fakeSink());
	sync.adopt([]);
	const realStartsWith = String.prototype.startsWith;
	let tests = 0;
	String.prototype.startsWith = function (...args) {
		tests++;
		return realStartsWith.apply(this, args);
	};
	let synced;
	try {
		synced = await sync.sync();
	} finally {
		String.prototype.startsWith = realStartsWith;
	}
	assert.equal(synced.ok, false, "no tree was read");
	assert.match(synced.error.message, /^3000 of the folder's changes did not land/);
	assert.ok(tests <= 10 * entries.length, `${tests} path tests for ${entries.length} entries`);
});

test("a folder at the entry cap syncs", async () => {
	const all = Array.from({ length: SYNC_MAX_ENTRIES }, (_, i) => file(`f${i}`));
	const sync = new FolderSync(listing((offset) => ({ entries: all.slice(offset, offset + 50_000), truncated: offset + 50_000 < all.length }), "offset"), fakeSink());
	assert.deepEqual(await sync.baseline(), { ok: true, value: undefined });
	const synced = await sync.sync();
	assert.equal(synced.ok, true, JSON.stringify(synced.error));
});

test("a listing past the entry cap fails as its pages come, never held whole", async () => {
	const page = { entries: Array.from({ length: 1000 }, (_, i) => file(`f${i}`)), truncated: true };
	const client = listing(() => page);
	const sync = new FolderSync(client, fakeSink());
	assert.deepEqual(await sync.baseline(), { ok: false, error: { code: "limit", message: `the run's folder holds more than ${SYNC_MAX_ENTRIES} entries, the most a synced folder holds` } });
	assert.ok(client.calls.length <= SYNC_MAX_ENTRIES / 1000 + 3, `${client.calls.length} pages asked for`);
});

test("a link or a mode of a path named __proto__ is kept like any other", async () => {
	for (const [entry, json] of [
		[link("__proto__", "t"), '{"modes":{},"links":{"__proto__":"t"}}'],
		[{ ...file("__proto__"), mode: 0o600 }, '{"modes":{"__proto__":384},"links":{}}'],
	]) {
		const state = { entries: [] };
		const sink = fakeSink();
		const sync = new FolderSync(scripted(state), sink);
		assert.deepEqual(await sync.baseline(), { ok: true, value: undefined });
		state.entries = [entry];
		assert.equal((await sync.sync()).ok, true);
		assert.deepEqual(
			sink.calls.filter(([method]) => method === "meta").map(([, meta]) => JSON.stringify(meta)),
			[json],
		);
	}
});

test("a sync given up while its puts are still open has removed nothing and recorded nothing: the sink holds every old file", async () => {
	let entries = [file("a"), file("b")];
	const client = {
		async call(method, params) {
			if (method === "files.list") return { ok: true, value: { entries, truncated: false } };
			if (method === "files.read") return { ok: true, value: { data: Buffer.from("A").toString("base64"), size: 1, eof: true } };
			return { ok: false, error: { code: "unsupported", message: method } };
		},
		close() {},
	};
	const sink = fakeSink();
	const sync = new FolderSync(client, sink);
	assert.deepEqual(await sync.baseline(), { ok: true, value: undefined });
	const put = sink.put;
	let open = 0;
	sink.put = (path, body) => (path === "c0" ? put(path, body) : new Promise(() => void open++));
	entries = [{ ...file("b"), mode: 0o600 }, ...Array.from({ length: 40 }, (_, i) => ({ ...file(`c${i}`), mtimeMs: 2 }))];
	const given = await Promise.race([sync.sync().then(() => "answered"), new Promise((resolve) => setTimeout(() => resolve("given up"), 300))]);
	assert.equal(given, "given up");
	assert.ok(open >= 8, `${open} puts open`);
	assert.deepEqual(sink.calls, [["put", "c0", "A"]], "what landed stays, and a, gone from the folder, is still held");
});

test("a sink that fails a put: the sync fails in words, deletes and meta wait, and the next sync sends it again", async () => {
	let entries = [file("a")];
	const client = {
		async call(method, params) {
			if (method === "files.list") return { ok: true, value: { entries, truncated: false } };
			if (method === "files.read") return { ok: true, value: { data: Buffer.from("A").toString("base64"), size: 1, eof: true } };
			if (method === "files.stat") return { ok: false, error: { code: "not_found", message: params.path } };
			return { ok: false, error: { code: "unsupported", message: method } };
		},
		close() {},
	};
	const sink = fakeSink();
	let refuse = true;
	const put = sink.put;
	sink.put = async (path, body) => (refuse ? { ok: false, error: { code: "unreachable", message: "the store is down" } } : put(path, body));
	const sync = new FolderSync(client, sink);
	assert.deepEqual(await sync.baseline(), { ok: true, value: undefined });
	entries = [{ ...file("b"), mtimeMs: 2 }];
	assert.deepEqual(await sync.sync(), { ok: false, error: { code: "unreachable", message: "1 of the folder's changes did not land, and are sent again at the next sync: b: the store is down", unlanded: ["b: the store is down"] } });
	assert.deepEqual(sink.calls, [], "a is not removed while b has not landed");
	refuse = false;
	assert.deepEqual(await sync.sync(), { ok: true, value: { put: 1, mkdir: 0, removed: 1, meta: false } });
	assert.deepEqual(sink.calls, [
		["put", "b", "A"],
		["remove", "a", "file"],
	]);
});

/** A ustar header of a file of `size` bytes, without its bytes. */
const fileHeader = (name, size) => {
	const block = Buffer.alloc(512);
	block.write(name, 0, "utf8");
	block.write("0000644\0", 100, "ascii");
	block.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "ascii");
	block.write("0", 156, "ascii");
	block.write("ustar\u000000", 257, "ascii");
	block.fill(0x20, 148, 156);
	let sum = 0;
	for (const byte of block) sum += byte;
	block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
	return block;
};

test("a file grown since the listing past the bytes a sync reads fails, kind limit, at its tar header, before its bytes are held", async () => {
	const huge = SYNC_MAX_BYTES + 1;
	for (const [entries, words] of [
		// Listed past a chunk: a tar.pull of it.
		[[file("big", 1024 ** 2)], `big: it grew since the listing past what is left of the ${SYNC_MAX_BYTES} bytes a sync reads`],
		// Listed at a byte, and read past a chunk now: a tar.pull of it too.
		[[file("small", 1)], `small: it grew since the listing past what is left of the ${SYNC_MAX_BYTES} bytes a sync reads`],
		// A new directory's tree.
		[[dir("d"), file("d/f", 1)], `d/: its files grew since the listing past what is left of the ${SYNC_MAX_BYTES} bytes a sync reads`],
	]) {
		let listed = [];
		const reads = [];
		const client = {
			async call(method, params) {
				if (method === "files.list" && params.path === "/workspace") return { ok: true, value: { entries: listed, truncated: false } };
				if (method === "files.list") return { ok: true, value: { entries: listed.filter((entry) => entry.path.startsWith(`${params.path}/`)), truncated: false } };
				// A chunk, then its end at the second (a read of the whole file would read it whole).
				if (method === "files.read") return { ok: true, value: { data: Buffer.alloc(params.length).toString("base64"), size: huge, eof: params.offset > 0 } };
				if (method === "tar.pull.begin") return { ok: true, value: { id: "t" } };
				if (method === "tar.pull.end") return { ok: true, value: {} };
				if (method === "tar.pull.read") {
					// The header, then zeros, as the file's bytes would come, for 8 reads (a cut archive, where nothing refuses it).
					reads.push(params.id);
					const name = entries[0].type === "dir" ? "./f" : entries[0].path.slice("/workspace/".length);
					return { ok: true, value: { data: (reads.length === 1 ? fileHeader(name, huge) : Buffer.alloc(512 * 1024)).toString("base64"), eof: reads.length === 8 } };
				}
				return { ok: false, error: { code: "unsupported", message: method } };
			},
			close() {},
		};
		const sink = fakeSink();
		const sync = new FolderSync(client, sink);
		assert.deepEqual(await sync.baseline(), { ok: true, value: undefined });
		listed = entries;
		assert.deepEqual(await sync.sync(), { ok: false, error: { code: "limit", message: `1 of the folder's changes did not land, and are sent again at the next sync: ${words}`, unlanded: [words] } });
		assert.equal(reads.length, 1, "no read past the header");
		assert.deepEqual(sink.calls.filter(([method]) => method === "put"), []);
	}
});

test("adopt: a kept computer's folder with no manifest; the next sync puts every file it holds, removes what the sink holds beyond them, and writes the modes and links", async () => {
	const state = { entries: [file("a"), dir("d"), { ...file("b"), mode: 0o600 }, link("l", "a")] };
	const sink = fakeSink();
	const sync = new FolderSync(scripted(state), sink);
	sync.adopt([["a", "file"], ["d", "dir"], ["d/x", "file"], ["gone", "file"]]);
	// Every file, the sink's copy of a included, and every directory, as nothing of the computer's copy is known.
	assert.deepEqual(await sync.sync(), { ok: true, value: { put: 2, mkdir: 1, removed: 2, meta: true } });
	assert.deepEqual(sink.calls.slice(0, 3).sort(), [["mkdir", "d"], ["put", "a", "A"], ["put", "b", "A"]]);
	assert.deepEqual(sink.calls.slice(3, 5).sort(), [["remove", "d/x", "file"], ["remove", "gone", "file"]], "removed once every put landed");
	assert.deepEqual(sink.calls[5], ["meta", { modes: { b: 0o600 }, links: { l: "a" } }]);
	assert.deepEqual(await sync.sync(), { ok: true, value: { put: 0, mkdir: 0, removed: 0, meta: false } }, "settled");
});

/** A client for a push: tar.push.* answered and what was written kept; files.list answers `listed` (an error, or the entries). */
function pushing({ pushFails, listed = { entries: [], truncated: false } }) {
	const sent = { calls: [], bytes: [] };
	return {
		sent,
		async call(method, params) {
			sent.calls.push(method);
			if (method === "tar.push.begin") return pushFails ? { ok: false, error: { code: "refused", message: pushFails } } : { ok: true, value: { id: "p1" } };
			if (method === "tar.push.write") {
				sent.bytes.push(Buffer.from(params.data, "base64"));
				return { ok: true, value: {} };
			}
			if (method === "tar.push.end") return { ok: true, value: { entries: 2 } };
			if (method === "files.list") return listed.error ? { ok: false, error: listed.error } : { ok: true, value: listed };
			return { ok: false, error: { code: "unsupported", message: `${method} is not scripted` } };
		},
		close() {},
	};
}
/** The mtime a ustar header (the 512 bytes at `at`) carries, in seconds. */
const headerMtime = (bytes, at) => Number.parseInt(bytes.subarray(at + 136, at + 147).toString("latin1"), 8);

test("push: each file is stamped with the pushed mtime in the tar, a directory is not, and the baseline is taken after the push ends", async () => {
	const client = pushing({ listed: { entries: [file("d/f", 3)], truncated: false } });
	const sync = new FolderSync(client, fakeSink());
	const entries = [
		{ name: "d", type: "dir", mode: 0o755 },
		{ name: "d/f", type: "file", mode: 0o644, body: Buffer.from("abc"), mtime: 1_700_000_000 },
	];
	assert.deepEqual(await sync.push(entries), { ok: true, value: undefined });
	assert.deepEqual(client.sent.calls, ["tar.push.begin", "tar.push.write", "tar.push.end", "files.list"], "the baseline's listing is read once the push has ended");
	const tar = Buffer.concat(client.sent.bytes);
	assert.equal(headerMtime(tar, 512), 946_684_800, "the file's own mtime is replaced by the pushed one, the year 2000");
	assert.notEqual(headerMtime(tar, 0), 946_684_800, "a directory keeps what it was given");
	assert.deepEqual(await sync.sync(), { ok: true, value: { put: 0, mkdir: 0, removed: 0, meta: false } }, "the listing it took is the manifest: nothing to put");
});

test("push: a push that fails says it was the push, its code kept, and takes no baseline; a listing that fails says it was the listing; no entries push an empty tar", async () => {
	const down = pushing({ pushFails: "the computer is full" });
	const pushed = await new FolderSync(down, fakeSink()).push([{ name: "f", type: "file", mode: 0o644, body: Buffer.from("x") }]);
	assert.deepEqual(pushed, { ok: false, error: { code: "refused", message: "could not be pushed into the computer: the computer is full" } });
	assert.deepEqual(down.sent.calls, ["tar.push.begin"], "no listing after a push that failed");
	const blind = pushing({ listed: { error: { code: "gone", message: "the computer went away" } } });
	const listed = await new FolderSync(blind, fakeSink()).push([{ name: "f", type: "file", mode: 0o644, body: Buffer.from("x") }]);
	assert.deepEqual(listed, { ok: false, error: { code: "gone", message: "pushed into the computer could not be listed: files.list of /workspace at 0: the computer went away" } });
	const none = pushing({});
	assert.deepEqual(await new FolderSync(none, fakeSink()).push([]), { ok: true, value: undefined });
	assert.deepEqual(none.sent.calls, ["tar.push.begin", "tar.push.write", "tar.push.end", "files.list"], "an empty folder is an empty tar, then its baseline");
});

test("push: a source that throws is a failed push in words (the push ended, no baseline); an abort lets the source go", async () => {
	const broken = pushing({});
	const throwing = (async function* () {
		yield { name: "a", type: "file", mode: 0o644, body: Buffer.from("a") };
		throw new Error("the store lost a");
	})();
	const failed = await new FolderSync(broken, fakeSink()).push(throwing);
	assert.deepEqual(failed, { ok: false, error: { code: "invalid", message: "could not be pushed into the computer: the tar source failed: the store lost a" } });
	assert.deepEqual(broken.sent.calls, ["tar.push.begin", "tar.push.end"], "the push that began was ended, and no listing followed");

	const stopped = new AbortController();
	let closed = false;
	let next = 0;
	const endless = {
		[Symbol.asyncIterator]: () => ({
			next: async () => {
				if (++next === 3) stopped.abort();
				return { done: false, value: { name: `f${next}`, type: "file", mode: 0o644, body: Buffer.from("x") } };
			},
			return: async () => {
				closed = true;
				return { done: true, value: undefined };
			},
		}),
	};
	const aborted = await new FolderSync(pushing({}), fakeSink()).push(endless, { signal: stopped.signal });
	assert.equal(aborted.ok, false);
	assert.match(aborted.error.message, /^could not be pushed into the computer: .*aborted/);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(closed, true, "the caller's entries are let go, as a push lets go of its tar");
});

test("moved: told as the listing, a file's bytes and each write come; a sync whose call waits or fails tells nothing more", async () => {
	const state = { entries: [] };
	const sink = fakeSink();
	const sync = new FolderSync(scripted(state), sink);
	assert.equal((await sync.baseline()).ok, true);
	let moves = 0;
	const moved = () => void moves++;
	state.entries = [file("a"), file("b"), dir("empty")];
	assert.equal((await sync.sync({ moved })).ok, true);
	// The listing, two reads, two puts and one directory at the least.
	assert.ok(moves >= 6, `${moves}`);
	const before = moves;
	state.entries = [file("a"), file("b"), dir("empty"), file("c")];
	let land;
	const put = sink.put;
	sink.put = () => new Promise((resolve) => (land = () => resolve({ ok: false, error: { code: "unreachable", message: "the store is down" } })));
	const waiting = sync.sync({ moved });
	while (land === undefined) await new Promise((resolve) => setImmediate(resolve));
	const atPut = moves;
	assert.ok(atPut > before);
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(moves, atPut, "a put that waits is no move");
	land();
	assert.equal((await waiting).ok, false);
	assert.equal(moves, atPut, "nor is one that failed");
	sink.put = put;
});

/** A sink whose check of the paths in `slow` runs out of its own time (`untilChanged`), or, with `waited`, behind another's. */
const slowSink = (slow, { waited = new Set() } = {}) => {
	const sink = fakeSink();
	const real = sink.put;
	sink.checks = [];
	sink.put = async (path, body) => {
		sink.checks.push(path);
		if (waited.has(path)) return { ok: false, error: { code: "refused", message: "not in time" } };
		return slow.has(path) ? { ok: false, error: { code: "refused", message: "not in time", untilChanged: true } } : real(path, body);
	};
	return sink;
};
const notSaved = (names, { found, links } = {}) => ({
	ok: false,
	error: {
		code: "refused",
		message: `${names.join(", ")} ${names.length === 1 ? "is" : "are"} not saved; files deleted since are kept in the saved copy until ${names.length === 1 ? "it is" : "they are"}`,
		unsaved: { paths: names, ...(found ? { found: true } : {}), ...(links ? { links: true } : {}) },
	},
});

test("a file whose check ran out of its own time is checked once, however many syncs follow, and each says it is not saved", async () => {
	const state = { entries: [] };
	const sink = slowSink(new Set(["big"]));
	const sync = new FolderSync(scripted(state), sink);
	assert.deepEqual(await sync.baseline(), { ok: true, value: undefined });
	state.entries = [file("big"), file("a")];
	assert.deepEqual(await sync.sync(), notSaved(["big"], { found: true }));
	assert.deepEqual(sink.calls, [["put", "a", "A"]], "the others land");
	state.entries = [file("big"), file("a"), file("n"), dir("e")];
	assert.deepEqual(await sync.sync(), notSaved(["big"]));
	assert.deepEqual(await sync.sync(), notSaved(["big"]));
	assert.equal(sink.checks.filter((path) => path === "big").length, 1);
	assert.deepEqual(sink.calls, [["put", "a", "A"], ["put", "n", "A"], ["mkdir", "e"]]);
	// A new runner's sync knows nothing of it, and checks it once more.
	const next = new FolderSync(scripted(state), sink);
	next.adopt([["a", "file"]]);
	assert.equal((await next.sync()).ok, false);
	assert.equal(sink.checks.filter((path) => path === "big").length, 2);
});

test("a file refused behind another's check is sent again at the next sync, and lands", async () => {
	const state = { entries: [] };
	const waited = new Set(["b"]);
	const sink = slowSink(new Set(["a"]), { waited });
	const sync = new FolderSync(scripted(state), sink);
	await sync.baseline();
	state.entries = [file("a"), file("b")];
	const first = await sync.sync();
	assert.equal(first.error.unsaved, undefined, "a change that is sent again fails the sync as before");
	assert.match(first.error.message, /^1 of the folder's changes did not land, and are sent again at the next sync: b: not in time; a is not saved/);
	waited.clear();
	assert.deepEqual(await sync.sync(), notSaved(["a"]));
	assert.deepEqual(sink.calls, [["put", "b", "A"]]);
	assert.deepEqual(sink.checks.toSorted(), ["a", "b", "b"]);
});

test("while a file is not saved every delete waits: parts joined into it, a file moved and grown; they land together once it does", async () => {
	const state = { entries: [file("p1"), { ...file("p2"), mode: 0o600 }, file("old"), dir("d"), file("d/x"), link("l", "p1")] };
	const slow = new Set(["whole", "new"]);
	const sink = slowSink(slow);
	const sync = new FolderSync(scripted(state), sink);
	await sync.baseline();
	state.entries = [file("whole", 2), file("new", 9), { ...file("s"), mode: 0o755 }];
	assert.deepEqual(await sync.sync(), notSaved(["new", "whole"].toSorted((a, b) => ["whole", "new"].indexOf(a) - ["whole", "new"].indexOf(b)), { found: true }));
	assert.deepEqual(sink.calls, [
		["put", "s", "A"],
		// p2 is still there, with the mode it was saved with; the refused ones have none.
		["meta", { modes: { p2: 0o600, s: 0o755 }, links: {} }],
	]);
	slow.delete("new");
	state.entries = [file("whole", 2), { ...file("new", 9), mtimeMs: 7 }, { ...file("s"), mode: 0o755 }];
	assert.deepEqual(await sync.sync(), notSaved(["whole"]));
	assert.equal(sink.calls.some(([method]) => method === "remove"), false);
	// Made small: checked again as it changed, and every waiting delete lands with it.
	slow.clear();
	state.entries[0] = { ...file("whole", 1), mtimeMs: 8 };
	const before = sink.calls.length;
	assert.deepEqual(await sync.sync(), { ok: true, value: { put: 1, mkdir: 0, removed: 5, meta: true } });
	assert.deepEqual(sink.calls.slice(before).map(([method, path]) => (method === "meta" ? method : `${method} ${path}`)), ["put whole", "remove p1", "remove p2", "remove old", "remove d/x", "remove d", "meta"]);
});

test("a file not saved and then deleted holds nothing back: the waiting deletes land in that sync", async () => {
	const state = { entries: [file("p1")] };
	const sink = slowSink(new Set(["whole"]));
	const sync = new FolderSync(scripted(state), sink);
	await sync.baseline();
	state.entries = [file("whole")];
	assert.equal((await sync.sync()).ok, false);
	state.entries = [];
	assert.deepEqual(await sync.sync(), { ok: true, value: { put: 0, mkdir: 0, removed: 1, meta: false } });
	assert.deepEqual(sink.calls, [["remove", "p1", "file"]]);
});

test("an older version of a file not saved stays on the sink, its mode with it; an emptied directory is recorded once its files' deletes land", async () => {
	const state = { entries: [{ ...file("f"), mode: 0o600 }, dir("d"), file("d/x")] };
	const slow = new Set(["f"]);
	const sink = slowSink(slow);
	const sync = new FolderSync(scripted(state), sink);
	await sync.baseline();
	state.entries = [{ ...file("f", 5), mode: 0o644, mtimeMs: 3 }, dir("d")];
	assert.deepEqual(await sync.sync(), notSaved(["f"], { found: true }));
	assert.deepEqual(await sync.sync(), notSaved(["f"]));
	assert.deepEqual(sink.calls, []);
	slow.clear();
	state.entries[0] = { ...state.entries[0], mtimeMs: 4 };
	assert.deepEqual(await sync.sync(), { ok: true, value: { put: 1, mkdir: 1, removed: 1, meta: true } });
	assert.deepEqual(sink.calls, [["put", "f", "A"], ["mkdir", "d"], ["remove", "d/x", "file"], ["meta", { modes: {}, links: {} }]]);
});

test("a deleted file whose place a new folder needs goes though another file is not saved", async () => {
	const state = { entries: [file("p"), file("q")] };
	const sink = slowSink(new Set(["big"]));
	const sync = new FolderSync(scripted(state), sink);
	await sync.baseline();
	state.entries = [file("big"), dir("p"), link("l", "x")];
	assert.deepEqual(await sync.sync(), notSaved(["big"], { found: true, links: true }));
	assert.deepEqual(sink.calls, [["remove", "p", "file"], ["mkdir", "p"], ["meta", { modes: {}, links: { l: "x" } }]]);
});

test("the last sync tries a file not saved once more, alone and after everything else: landed, the waiting deletes land too; refused again, it says so", async () => {
	for (const lands of [true, false]) {
		const state = { entries: [file("p")] };
		const slow = new Set(["big"]);
		const sink = slowSink(slow);
		const sync = new FolderSync(scripted(state), sink);
		await sync.baseline();
		state.entries = [file("big")];
		await sync.sync();
		if (lands) slow.clear();
		state.entries = [file("big"), file("n")];
		sink.checks.length = 0;
		const last = await sync.sync({ last: true });
		assert.deepEqual(sink.checks, ["n", "big"]);
		if (lands) {
			assert.deepEqual(last, { ok: true, value: { put: 1, mkdir: 0, removed: 1, meta: false } });
			assert.deepEqual(sink.calls, [["put", "n", "A"], ["put", "big", "A"], ["remove", "p", "file"]]);
		} else {
			assert.deepEqual(last, notSaved(["big"], { found: true }));
			assert.deepEqual(sink.calls, [["put", "n", "A"]]);
		}
	}
	// Several: the smallest first, whatever order they were refused in.
	const several = { entries: [] };
	const all = slowSink(new Set(["a", "b", "c"]));
	const three = new FolderSync(scripted(several), all);
	await three.baseline();
	several.entries = [file("a", 3), file("b", 1), file("c", 2)];
	await three.sync();
	all.checks.length = 0;
	await three.sync({ last: true });
	assert.deepEqual(all.checks, ["b", "c", "a"]);
	// `quiet`: what those tries do is no movement, the sync before them is.
	for (const quiet of [false, true]) {
		let moves = 0;
		all.checks.length = 0;
		const during = [];
		const put = all.put;
		all.put = async (...args) => (during.push(moves), put(...args));
		await three.sync({ last: true, quiet, moved: () => void (moves += 1) });
		all.put = put;
		assert.deepEqual(all.checks, ["b", "c", "a"]);
		assert.equal(during[0] < during[2], !quiet, JSON.stringify(during));
		assert.equal(moves === during[0], quiet);
	}
	// One refused for the first time by the last sync itself is not tried twice in it.
	const state = { entries: [] };
	const sink = slowSink(new Set(["big"]));
	const sync = new FolderSync(scripted(state), sink);
	await sync.baseline();
	state.entries = [file("big")];
	assert.equal((await sync.sync({ last: true })).ok, false);
	assert.deepEqual(sink.checks, ["big"]);
});

test("a file not saved whose name holds a control character is named quoted, on one line", async () => {
	const state = { entries: [] };
	const sync = new FolderSync(scripted(state), slowSink(new Set(["a\nb"])));
	await sync.baseline();
	state.entries = [file("a\nb")];
	assert.match((await sync.sync()).error.message, /^"a\\nb" is not saved; /);
});

/** A sink whose calls each take a turn of the timers: `most` of each method at once, and every call in the order it ended. */
const turnSink = (refuse = () => false) => {
	const open = {};
	const sink = { most: {}, ended: [] };
	for (const method of ["put", "remove", "mkdir"]) {
		sink[method] = async (path) => {
			open[method] = (open[method] ?? 0) + 1;
			sink.most[method] = Math.max(sink.most[method] ?? 0, open[method]);
			await new Promise((resolve) => setTimeout(resolve, 5));
			open[method]--;
			if (refuse(method, path)) return { ok: false, error: { code: "unreachable", message: "the store is down" } };
			sink.ended.push(`${method} ${path}`);
			return { ok: true, value: undefined };
		};
	}
	sink.meta = async () => ({ ok: true, value: undefined });
	return sink;
};

test("deletes go many at once: a folder's files, then its directories, the deepest first; one the store refuses fails the sync and goes at the next", async () => {
	const entries = [];
	for (const path of ["a", "a/b", "a/b/c"]) {
		entries.push(dir(path));
		for (let i = 0; i < 40; i++) entries.push(file(`${path}/f${i}`));
	}
	const state = { entries };
	let down = true;
	const sink = turnSink((method, path) => down && method === "remove" && path === "a/b/f7");
	const sync = new FolderSync(scripted(state), sink);
	assert.deepEqual(await sync.baseline(), { ok: true, value: undefined });
	state.entries = [];
	const synced = await sync.sync();
	assert.equal(synced.ok, false);
	assert.match(synced.error.message, /^1 of the folder's changes did not land, and are sent again at the next sync: a\/b\/f7: the store is down/);
	assert.equal(sink.most.remove, 32);
	assert.deepEqual(sink.ended.slice(-3), ["remove a/b/c", "remove a/b", "remove a"]);
	down = false;
	assert.deepEqual(await sync.sync(), { ok: true, value: { put: 0, mkdir: 0, removed: 1, meta: false } });
	assert.equal(sink.ended.at(-1), "remove a/b/f7");
});

test("a file due its second read in a folder shut meanwhile is still read again once the folder opens", async () => {
	const { state, sink, client, now, sync } = overCap([]);
	assert.equal((await sync.baseline()).ok, true);
	state.entries = [dir("d"), file("d/a")];
	assert.equal((await sync.sync()).ok, true);
	const { call } = client;
	client.call = (method, params) => (method === "files.list" && params.path === "/workspace/d" ? DENIED : call(method, params));
	state.entries = [dir("d", 0)];
	assert.equal((await sync.sync()).ok, false);
	client.call = call;
	// Rewritten in the tick it was listed in: the same size and time.
	state.entries = [dir("d"), file("d/a")];
	state.body = () => "y";
	now.ms += 2_000;
	assert.equal((await sync.sync()).ok, true);
	assert.deepEqual(sink.calls, [["put", "d/a", "x"], ["put", "d/a", "y"]]);
});

/** A computer whose folder is `state.entries` (paged by a thousand) and whose files read as `state.body`, and a sink that
 *  keeps what it was given. A tar finds its files gone, so they are read one by one. */
function overCap(entries) {
	const state = { entries, body: () => "x", reads: [], tars: [] };
	const client = {
		async call(method, params) {
			const { entries: all } = state;
			if (method === "files.list") {
				const from = params.after === undefined ? (params.offset ?? 0) : all.findIndex((one) => one.path === params.after) + 1;
				return { ok: true, value: { entries: all.slice(from, from + 1000), truncated: from + 1000 < all.length } };
			}
			if (method === "files.read") {
				state.reads.push(params.path.slice("/workspace/".length));
				const data = Buffer.from(state.body(params.path));
				return { ok: true, value: { data: data.toString("base64"), size: data.length, eof: true } };
			}
			if (method.startsWith("tar.")) {
				state.tars.push(params.path);
				return { ok: false, error: { code: "not_found", message: method } };
			}
			if (method === "files.stat") {
				const own = all.find((one) => one.path === params.path);
				return own === undefined ? NOT_THERE : { ok: true, value: own };
			}
			return { ok: false, error: { code: "unsupported", message: method } };
		},
		close() {},
	};
	const sink = fakeSink();
	const now = { ms: 10_000 };
	return { state, sink, client, now, sync: new FolderSync(client, sink, { now: () => now.ms }) };
}
const many = (at, n, size = 1) => [dir(at), ...Array.from({ length: n }, (_, i) => file(`${at}/f${String(i).padStart(6, "0")}`, size))];
const sorted = (entries) => entries.sort((a, b) => (a.path < b.path ? -1 : 1));
const written = (sink, method = "put") => sink.calls.filter(([one]) => one === method).map(([, path]) => path);

test("a folder over the entry cap for one subfolder: a new file beside it is saved, the subfolder is not, and the answer names it by its folder and its numbers", async () => {
	const { state, sink, sync } = overCap([]);
	assert.equal((await sync.baseline()).ok, true);
	state.entries = sorted([...many("deps", SYNC_MAX_ENTRIES + 1), file("report.md")]);
	const synced = await sync.sync();
	assert.deepEqual(written(sink), ["report.md"]);
	assert.equal(synced.ok, false);
	assert.equal(synced.error.code, "limit");
	assert.equal(synced.error.message, `the run's folder holds ${SYNC_MAX_ENTRIES + 3} entries, more than ${SYNC_MAX_ENTRIES}, the most a synced folder holds, so this is not saved: deps/ (${SYNC_MAX_ENTRIES + 2} entries, less than 1 MiB). Make it smaller, or keep it outside /workspace; until then files deleted since are kept in the saved copy. The rest is saved`);
	assert.deepEqual([synced.error.unsaved.left("report.md"), synced.error.unsaved.left("deps"), synced.error.unsaved.left("deps/f000001")], [false, true, true]);
	assert.doesNotMatch(synced.error.message, /f0000/, "no file's name");
	assert.deepEqual(state.tars, [], "nothing of it is read");
});

test("over the entry cap: a file saved before and changed since is saved anew, there and in the folder left out; one deleted since stays in the saved copy until the folder is under the cap", async () => {
	const { state, sink, sync } = overCap(sorted([...many("deps", 5), file("a.txt"), file("b.txt")]));
	assert.equal((await sync.baseline()).ok, true);
	state.entries = sorted([...many("deps", SYNC_MAX_ENTRIES).map((one) => (one.path.endsWith("/f000002") ? { ...one, mtimeMs: 9 } : one)), { ...file("a.txt"), mtimeMs: 9 }]);
	assert.equal((await sync.sync()).error.code, "limit");
	assert.deepEqual(written(sink).sort(), ["a.txt", "deps/f000002"]);
	assert.deepEqual(written(sink, "remove"), [], "b.txt is kept");
	state.entries = sorted([...many("deps", 5), { ...file("a.txt"), mtimeMs: 9 }]);
	assert.equal((await sync.sync()).ok, true);
	assert.deepEqual(written(sink, "remove"), ["b.txt"]);
});

test("a project whose dependencies are over the cap: the project's own files are saved, its dependencies are left whole, and it is never read as one tar", async () => {
	const { state, sink, sync } = overCap([]);
	assert.equal((await sync.baseline()).ok, true);
	state.entries = sorted([dir("app"), file("app/package.json"), ...many("app/src", 40), ...many("app/deps", 30_000)]);
	const synced = await sync.sync();
	assert.deepEqual(written(sink).filter((path) => !path.startsWith("app/src/")), ["app/package.json"]);
	assert.equal(written(sink).length, 41);
	assert.match(synced.error.message, /not saved: app\/deps\/ \(30001 entries, less than 1 MiB\)\. /);
	assert.ok(!state.tars.includes("/workspace/app"), `${state.tars}`);
});

test("many folders over the cap together: the smaller ones are saved while there is room, and what the sink holds never passes the cap, over several syncs", async () => {
	const { state, sink, sync } = overCap([]);
	assert.equal((await sync.baseline()).ok, true);
	state.entries = sorted([...many("a", 4_000), ...many("b", 6_000), ...many("c", 7_000), ...many("d", 9_000)]);
	assert.match((await sync.sync()).error.message, /not saved: d\/ \(9001 entries, /);
	const held = () => new Set(written(sink)).size;
	assert.equal(held(), 17_000);
	state.entries = sorted([...state.entries, ...many("e", 2_900), ...many("g", 500)]);
	const again = await sync.sync();
	assert.match(again.error.message, /not saved: d\/ .*, e\/ \(2901 entries, /);
	assert.equal(held(), 17_500);
	assert.ok(held() <= SYNC_MAX_ENTRIES);
});

test("over the entry cap: a new folder whose whole content is left out is still made, and a move of a folder that something of was left out of says so", async () => {
	const { state, sink, sync } = overCap([]);
	assert.equal((await sync.baseline()).ok, true);
	state.entries = sorted([dir("app"), ...many("app/deps", SYNC_MAX_ENTRIES + 1), dir("site"), ...many("site/deps", SYNC_MAX_ENTRIES + 1), file("site/main.js")]);
	const { unsaved } = (await sync.sync()).error;
	assert.deepEqual([written(sink), written(sink, "mkdir")], [["site/main.js"], ["app"]]);
	assert.deepEqual(["app", "site", "site/deps", "site/main.js", "other"].map((path) => unsaved.left(path)), [true, true, true, false, false]);
});

/** What a sync that left `n` entries out by their name, or as folders its user can't read, answers: they are counted. */
const keptOut = (n = 1) => `not saved: ${n} ${n === 1 ? "entry" : "entries"} that can't be kept; until then files deleted since are kept in the saved copy. The rest is saved`;
/** What it says of them to its caller: `entries`, with all listed under them. */
const unkeptOf = (reason, paths, count = paths.length, entries = count) => ({ named: paths.map((path) => ({ path: path.replace(/\/$/, ""), dir: path.endsWith("/"), reason })), count, entries });
/** The answer of a files.list the computer, or its provider, turns down. */
const DENIED = { ok: false, error: { code: "denied", message: "permission denied" } };

test("a file whose name no sink can keep is left out alone: a hundred new files beside it are saved, it is named with why and what to do, nothing is deleted; renamed, the next sync is whole", async () => {
	const { state, sink, sync } = overCap([file("old"), file("stays")]);
	assert.equal((await sync.baseline()).ok, true);
	const fresh = Array.from({ length: 100 }, (_, i) => file(`n${String(i).padStart(3, "0")}`));
	state.entries = sorted([...fresh, file("a\\b"), file("stays")]);
	const synced = await sync.sync();
	assert.equal(written(sink).length, 100);
	assert.deepEqual([written(sink, "remove"), written(sink).includes("a\\b")], [[], false]);
	assert.deepEqual([synced.ok, synced.error.code, synced.error.message], [false, "refused", keptOut()]);
	const { unsaved } = synced.error;
	assert.deepEqual([unsaved.paths, unsaved.found, unsaved.unkept], [[], true, unkeptOf("name", ["a\\b"])]);
	assert.deepEqual(["a\\b", "n001", "stays"].map((path) => unsaved.left(path)), [true, false, false]);
	assert.equal((await sync.sync()).error.unsaved.found, undefined, "left out before: not this sync's");
	state.entries = sorted([...fresh, file("ab"), file("stays")]);
	assert.deepEqual(await sync.sync(), { ok: true, value: { put: 1, mkdir: 0, removed: 1, meta: false } });
	assert.deepEqual([written(sink).at(-1), written(sink, "remove")], ["ab", ["old"]]);
});

test("a folder with such a name is left out with all it holds and never listed deeper or read", async () => {
	const { state, sink, client, sync } = overCap([file("old")]);
	assert.equal((await sync.baseline()).ok, true);
	const deep = `app/x\\y${"/d".repeat(14)}`;
	const listed = [];
	const { call } = client;
	client.call = (method, params) => (method === "files.list" && listed.push(params.path), call(method, params));
	state.entries = sorted([dir("app"), ...many("app/src", 100), dir("app/x\\y"), file("app/x\\y/one"), dir(deep), file("app/main")]);
	const synced = await sync.sync();
	assert.equal(written(sink).length, 101);
	assert.deepEqual([written(sink, "remove"), written(sink, "mkdir")], [[], []]);
	assert.equal(synced.error.message, keptOut());
	assert.deepEqual(synced.error.unsaved.unkept, unkeptOf("name", ["app/x\\y/"], 1, 3), "named once, by the folder");
	assert.deepEqual(["app", "app/x\\y", "app/x\\y/one", "app/main", "app/src"].map((path) => synced.error.unsaved.left(path)), [true, true, true, false, false]);
	assert.deepEqual(new Set(listed), new Set(["/workspace"]));
	assert.ok(!state.reads.some((path) => path.includes("\\")), `${state.reads}`);
	state.entries = sorted([dir("app"), ...many("app/src", 100), dir("app/xy"), file("app/xy/one"), file("app/main")]);
	assert.equal((await sync.sync()).ok, true);
	assert.deepEqual([written(sink).at(-1), written(sink, "remove")], ["app/xy/one", ["old"]]);
});

test("more than three entries that can't be kept: three are named, the rest counted", async () => {
	const { state, sync } = overCap([]);
	assert.equal((await sync.baseline()).ok, true);
	state.entries = ["a\\", "b\\", "c\\", "d\\", "e\\"].map((name) => file(name));
	const { message, unsaved } = (await sync.sync()).error;
	assert.deepEqual([message, unsaved.unkept], [keptOut(5), unkeptOf("name", ["a\\", "b\\", "c\\"], 5)]);
});

test("a sync's answer says an entry that can't be kept in its caller's words alone, and holds its name as it is", async () => {
	const { state, sync } = overCap([]);
	assert.equal((await sync.baseline()).ok, true);
	state.entries = [file("a\\\nb")];
	const told = [];
	const { message, unsaved } = (await sync.sync({ unkept: (one) => (told.push(one), "one of them") })).error;
	assert.deepEqual([message, unsaved.unkept, told], ["not saved: one of them; until then files deleted since are kept in the saved copy. The rest is saved", unkeptOf("name", ["a\\\nb"]), [unsaved.unkept]]);
	assert.equal((await sync.sync()).error.message, keptOut(), "none given: counted");
});

test("a folder that can't be read rules out every archive above it: what is beside it is read in parts, never as one archive that it would end", async () => {
	const before = [dir("p"), dir("p/q"), dir("p/q/shut"), file("p/q/shut/a"), ...many("p/q/src", 6), dir("p/r")];
	const { state, sink, client, sync } = overCap(before);
	assert.equal((await sync.baseline()).ok, true);
	const { call } = client;
	client.call = (method, params) => (method === "files.list" && params.path === "/workspace/p/q/shut" ? DENIED : call(method, params));
	const changed = many("p/q/src", 6).map((one) => (one.type === "file" ? { ...one, mtimeMs: 9 } : one));
	state.entries = sorted([dir("p"), dir("p/q"), dir("p/q/shut", 0), ...changed, dir("p/r"), ...many("p/r/new", 6)]);
	assert.deepEqual((await sync.sync()).error.unsaved.unkept, unkeptOf("unreadable", ["p/q/shut/"]));
	assert.equal(written(sink).length, 12);
	assert.deepEqual([...state.tars].sort(), ["/workspace/p/q/src", "/workspace/p/r/new"]);
	assert.deepEqual(written(sink, "remove"), []);
});

test("a new folder that can't be read is left out and named, and rules out the archives above it, wherever it is; one found empty, whoever may read it, is asked for again only once it changes", async () => {
	const { state, sink, client, sync } = overCap([]);
	assert.equal((await sync.baseline()).ok, true);
	const { call } = client;
	const asked = [];
	client.call = (method, params) => {
		if (method !== "files.list" || params.path === "/workspace") return call(method, params);
		asked.push(params.path.slice("/workspace/".length));
		return ["/workspace/n/shut", "/workspace/alone"].includes(params.path) ? DENIED : { ok: true, value: { entries: [], truncated: false } };
	};
	state.entries = sorted([dir("n"), dir("n/empty"), dir("n/own", 0o700), dir("n/shut", 0), ...many("n/src", 6), dir("alone", 0)]);
	assert.deepEqual((await sync.sync()).error.unsaved.unkept, unkeptOf("unreadable", ["alone/", "n/shut/"]));
	assert.deepEqual([[...new Set(asked)].sort(), state.tars], [["alone", "n/empty", "n/own", "n/shut"], ["n/src"].map((path) => `/workspace/${path}`)]);
	assert.deepEqual([written(sink).length, written(sink, "mkdir")], [6, ["n/own", "n/empty"].sort()], "neither is saved as an empty folder");
	assert.ok(!Object.hasOwn(sink.calls.findLast(([one]) => one === "meta")[1].modes, "alone"), "nor its mode");
	asked.length = 0;
	assert.equal((await sync.sync()).ok, false);
	assert.deepEqual([...new Set(asked)].sort(), ["alone", "n/shut"]);
	asked.length = 0;
	state.entries.find(({ path }) => path === "/workspace/n/own").mtimeMs = 9;
	await sync.sync();
	assert.ok(asked.includes("n/own"));
});

test("a sync that skipped a file beside what it left out names both before it says that the rest is saved", async () => {
	const skipped = "big is not saved; files deleted since are kept in the saved copy until it is";
	for (const [more, words] of [
		[[file("a\\b")], "not saved: 1 entry that can't be kept; until then files deleted since are kept in the saved copy"],
		[many("deps", SYNC_MAX_ENTRIES + 1), `the run's folder holds ${SYNC_MAX_ENTRIES + 4} entries, more than ${SYNC_MAX_ENTRIES}, the most a synced folder holds, so this is not saved: deps/ (${SYNC_MAX_ENTRIES + 2} entries, less than 1 MiB). Make it smaller, or keep it outside /workspace; until then files deleted since are kept in the saved copy`],
	]) {
		const { state, client } = overCap([]);
		const sink = slowSink(new Set(["big"]));
		const sync = new FolderSync(client, sink);
		assert.equal((await sync.baseline()).ok, true);
		state.entries = sorted([...more, file("big"), file("n")]);
		const { error } = await sync.sync();
		assert.deepEqual([error.message, error.unsaved.paths, written(sink)], [`${words}; ${skipped}. The rest is saved`, ["big"], ["n"]]);
	}
});

test("a sync that left something out does not say that the rest is saved while a file is still being written, a listed file went before it was read, or a folder listed empty holds something by now", async () => {
	const big = file("big", 2 * 1024 * 1024);
	for (const [name, more, answers] of [
		["nothing else", [], () => undefined],
		["being written", [big], (method, path) => (method === "files.stat" && path === "/workspace/big" ? { ok: true, value: { ...big, path, mtimeMs: big.mtimeMs + 1 } } : undefined)],
		["went", [file("went")], (method, path) => (path === "/workspace/went" && method !== "files.list" ? NOT_THERE : undefined)],
		["filled", [dir("d")], (method, path) => (method === "files.list" && path === "/workspace/d" ? { ok: true, value: { entries: [file("d/new")], truncated: false } } : undefined)],
	]) {
		const { state, sink, client, sync } = overCap(sorted([dir("d"), file("d/a")]));
		assert.equal((await sync.baseline()).ok, true);
		const call = client.call;
		client.call = async (method, params) => answers(method, params.path) ?? call(method, params);
		state.entries = sorted([file("a\\b"), file("n"), ...more]);
		const { error } = await sync.sync({ moving: () => {} });
		assert.deepEqual([error.message, written(sink)], [`not saved: 1 entry that can't be kept; until then files deleted since are kept in the saved copy${name === "nothing else" ? ". The rest is saved" : ""}`, ["n"]], name);
	}
});

test("a folder of which nothing is saved and whose own listing is answered invalid is left out and named, wherever a listing meets it, and the rest is saved; with something of it saved, or its own entry not there to see, the sync fails; turned down at the second ask, it is unreadable only where its mode shuts someone out", async () => {
	const invalid = { ok: false, error: { code: "invalid", message: "readdirent: input/output error" } };
	const deep = Array.from({ length: 16 }, (_, i) => `d${i}`).join("/");
	const above = Array.from({ length: 15 }, (_, i) => dir(deep.split("/").slice(0, i + 1).join("/")));
	for (const [bad, saved, entry, out, { mode = 0o700, second = invalid, reason = "unlisted", code = "invalid" } = {}] of [
		["n/bad", [], undefined, true],
		[deep, [], undefined, true],
		["n/bad", [file("n/bad/a")], undefined, false],
		["n/bad", [link("n/bad/to", "a")], undefined, false],
		[deep, [file(`${deep}/a`)], undefined, false],
		["n/bad", [], invalid, false],
		["n/bad", [], undefined, true, { second: DENIED, reason: "unreadable" }],
		[deep, [], undefined, false, { mode: 0o755, second: DENIED, code: "denied" }],
	]) {
		const name = `${bad} ${saved.length} ${entry?.ok} ${mode} ${second === invalid}`;
		const parents = bad === deep ? above : [dir("n")];
		const { state, sink, client, sync } = overCap(sorted([...parents, dir(bad, mode), ...saved, file("old")]));
		const { call } = client;
		let [broken, looks] = [false, 0];
		client.call = async (method, params) => {
			if (broken && params.path === `/workspace/${bad}` && method === "files.list") return params.depth === 1 && ++looks === 2 ? second : invalid;
			if (broken && params.path === `/workspace/${bad}` && method === "files.stat" && entry) return entry;
			if (method !== "files.list") return call(method, params);
			const entries = state.entries.filter((one) => one.path.startsWith(`${params.path}/`) && one.path.slice(params.path.length + 1).split("/").length <= 16);
			return { ok: true, value: { entries, truncated: false } };
		};
		assert.equal((await sync.baseline()).ok, true, name);
		broken = true;
		state.entries = sorted([...parents, dir(bad, mode), file("new")]);
		const { error } = await sync.sync();
		if (out) {
			assert.deepEqual([error.code, error.unsaved?.unkept], ["refused", unkeptOf(reason, [`${bad}/`])], name);
			assert.deepEqual([written(sink), written(sink, "remove")], [["new"], []], name);
		} else assert.deepEqual([error.code, error.unsaved, sink.calls], [code, undefined, []], name);
	}
});

test("a folder anybody may read, whose listing fails below the top without a word: what is saved under it stays, a link too; a new one is named and never saved as an empty folder, and a saved file moved into it is not deleted", async () => {
	const invalid = { ok: false, error: { code: "invalid", message: "readdirent: input/output error" } };
	// computerd's list from above keeps such a folder, without what it holds; a list of it alone fails, and what is in it is there to stat.
	for (const [name, { saved = [], adopted, code }] of Object.entries({
		"a file under it": { saved: [dir("bad"), file("bad/a")], code: "invalid" },
		"a file deeper": { saved: [dir("bad"), dir("bad/in"), file("bad/in/a")], code: "invalid" },
		"a link alone": { saved: [dir("bad"), link("bad/to", "x")], code: "invalid" },
		"a file whose folder no saved entry names": { saved: [dir("bad"), dir("bad/in"), file("bad/in/a")], adopted: ["bad/in/a"], code: "invalid" },
		"a new folder, a saved file moved into it": {},
	})) {
		const { state, sink, client, sync } = overCap(sorted([...saved, file("old")]));
		if (adopted) sync.adopt([...adopted, "old"].map((path) => [path, "file", 1]));
		else assert.equal((await sync.baseline()).ok, true, name);
		const there = saved.length === 0 ? [file("bad/old")] : [...saved.slice(1), file("old")];
		const { call } = client;
		client.call = async (method, params) => {
			if (method === "files.list" && params.path === "/workspace/bad") return invalid;
			const inside = method === "files.stat" ? there.find(({ path }) => path === params.path) : undefined;
			return inside ? { ok: true, value: inside } : call(method, params);
		};
		state.entries = sorted([dir("bad"), ...(saved.length === 0 ? [] : [file("old")]), file("new")]);
		const synced = await sync.sync();
		const did = JSON.stringify([synced, sink.calls]);
		assert.deepEqual(written(sink, "remove"), [], `${name}: nothing is deleted ${did}`);
		assert.deepEqual(written(sink, "mkdir"), [], `${name}: no empty folder ${did}`);
		assert.equal(synced.ok, false, `${name} ${did}`);
		if (code) assert.deepEqual([synced.error.code, synced.error.unsaved], [code, undefined], `${name} ${did}`);
		else assert.deepEqual([synced.error.unsaved?.unkept, written(sink)], [unkeptOf("unlisted", ["bad/"]), ["new"]], `${name} ${did}`);
	}
});

test("what a listing says it missed is left out and named, by why, and the rest is saved; a path that is not in the folder fails the sync, which writes nothing", async () => {
	const miss = (path, why, isDir = false) => ({ path: `/workspace/${path}`, dir: isDir, why });
	const parents = [dir("n"), dir("n/d")];
	for (const [name, { saved = [], now = [], missed, more, alone, left, count, entries, put = ["new"], fails }] of Object.entries({
		"a path too long": { missed: [miss("n/long", "too_long")], left: ["too_long", ["n/long"]] },
		"a file with a fault": { missed: [miss("n/f", "fault")], left: ["unlisted", ["n/f"]] },
		"a file with a fault in a new folder, which is then no archive": { now: many("m", 6), missed: [miss("m/bad", "fault")], left: ["unlisted", ["m/bad"]], put: [...many("m", 6).slice(1).map(({ path }) => path.slice("/workspace/".length)), "new"] },
		"a folder with a fault, some of it listed": { now: [file("n/d/a"), dir("n/d/e"), file("n/d/e/b")], missed: [miss("n/d", "fault", true)], left: ["unlisted", ["n/d/"]] },
		"a new folder that anybody may read, with a fault, and nothing of it listed": { now: [dir("n/new")], missed: [miss("n/new", "fault", true)], alone: "n/new", left: ["unlisted", ["n/new/"]] },
		"a folder with a fault, more missed in it, which is not named apart": { now: [dir("n/new"), file("n/new/a"), file("n/new/b\\c")], missed: [miss("n/new", "fault", true), miss("n/new/x", "fault"), miss("n/new/y", "denied", true)], left: ["unlisted", ["n/new/"]] },
		"a folder only counted, found by a listing of its own, which counts once": { now: [dir("n/new")], missed: [miss("n/f", "fault")], more: 1, alone: "n/new", left: ["unlisted", ["n/f", "n/new/"]] },
		"a new folder that anybody may read, denied": { now: [dir("n/new")], missed: [miss("n/new", "denied", true)], left: ["unreadable", ["n/new/"]] },
		"a folder shut": { saved: [file("n/d/a")], missed: [miss("n/d", "denied", true)], left: ["unreadable", ["n/d/"]] },
		"a folder that may be listed and not entered": { saved: [file("n/d/a")], missed: [miss("n/d/a", "denied"), miss("n/d/b", "denied", true)], left: ["unreadable", ["n/d/"]] },
		"one entry denied beside others": { now: [file("n/d/a")], missed: [miss("n/d/b", "denied")], left: ["unlisted", ["n/d/b"]], put: ["n/d/a", "new"] },
		"a name no sink takes": { missed: [miss("n/a\\b", "fault")], left: ["name", ["n/a\\b"]] },
		"more than are named": { now: many("n/src", 6), missed: [miss("n/f", "fault")], more: 7, left: ["unlisted", ["n/f"]], count: 8, put: [...many("n/src", 6).slice(1).map(({ path }) => path.slice("/workspace/".length)), "new"] },
		"a saved file with a folder in its place, while something is only counted": { saved: [file("n/f")], now: [dir("n/f"), file("n/f/a")], missed: [], more: 1, left: ["file", ["n/f/"]], count: 2, entries: 3 },
		"a path that is not in the folder": { missed: [{ path: "/etc/x", dir: false, why: "fault" }], fails: "refused" },
	})) {
		const { state, sink, client, sync } = overCap(sorted([...parents, ...saved, file("old")]));
		assert.equal((await sync.baseline()).ok, true, name);
		const { call } = client;
		client.call = async (method, params) => {
			if (method === "files.list" && alone && params.path === `/workspace/${alone}`) return { ok: false, error: { code: "invalid", message: "readdirent: input/output error" } };
			const answer = await call(method, params);
			return method === "files.list" && params.path === "/workspace" ? { ok: true, value: { ...answer.value, missed: { entries: missed, ...(more ? { more } : {}) } } } : answer;
		};
		state.entries = sorted([...parents, ...now, file("new")]);
		const { ok, error } = await sync.sync();
		assert.equal(ok, false, name);
		if (fails) {
			assert.deepEqual([error.code, error.unsaved, sink.calls], [fails, undefined, []], name);
			continue;
		}
		assert.deepEqual([error.code, error.unsaved?.unkept], ["refused", unkeptOf(left[0], left[1], count, entries)], name);
		assert.deepEqual([written(sink).sort(), written(sink, "remove"), state.tars], [put, [], []], name);
		assert.ok(!written(sink, "mkdir").some((path) => left[1].includes(`${path}/`)), `${name}: no empty folder in its place`);
	}
});

test("a saved entry a listing says it missed stays as it is saved, the rest is saved, and the sync fails to be made again; once it can be listed, its newer bytes are put", async () => {
	const miss = (path, why, isDir = false) => ({ path: `/workspace/${path}`, dir: isDir, why });
	const parents = [dir("n"), dir("n/d")];
	for (const [name, { path, now = [], missed, code = "invalid", put = ["new"] }] of Object.entries({
		"a file with a fault": { path: "n/f", missed: miss("n/f", "fault") },
		"a folder that is not listed": { path: "n/d/a", now: "no n/d", missed: miss("n/d", "fault", true) },
		"a folder that is listed, with some of what it holds": { path: "n/d/a", now: [file("n/d/b")], missed: miss("n/d", "fault", true) },
		"a file denied beside others": { path: "n/d/a", now: [file("n/d/b")], missed: miss("n/d/a", "denied"), code: "denied", put: ["n/d/b", "new"] },
	})) {
		const { state, sink, client, sync } = overCap(sorted([...parents, file(path), file("old")]));
		assert.equal((await sync.baseline()).ok, true, name);
		const { call } = client;
		let broken = true;
		client.call = async (method, params) => {
			const answer = await call(method, params);
			return broken && method === "files.list" && params.path === "/workspace" ? { ok: true, value: { ...answer.value, missed: { entries: [missed] } } } : answer;
		};
		state.entries = sorted([...(now === "no n/d" ? [dir("n")] : [...parents, ...now]), file("new")]);
		for (const made of ["the sync", "the next one"]) {
			const { ok, error } = await sync.sync();
			assert.deepEqual([ok, error?.code, error?.unsaved], [false, code, undefined], `${name}, ${made}`);
			assert.equal(error.message, "1 of the folder's changes did not land, and are sent again at the next sync: 1 entry of which something is saved could not be listed", name);
			assert.deepEqual([written(sink).sort(), sink.calls.length, state.tars], [put, put.length, []], `${name}, ${made}: nothing is deleted or written in its place`);
			assert.ok(sync.known().entries.some(([known]) => known === path), `${name}: known as saved`);
		}
		broken = false;
		state.entries = sorted([...parents, ...(Array.isArray(now) ? now : []), file(path, 2), file("new"), file("old")]);
		sink.calls.length = 0;
		state.body = (at) => (at.endsWith(`/${path}`) ? "xy" : "x");
		const mended = await sync.sync();
		assert.equal(mended.ok, true, `${name} ${JSON.stringify(mended)}`);
		assert.ok(written(sink).includes(path), `${name}: its newer bytes`);
		assert.deepEqual(written(sink, "remove"), [], name);
	}
});

test("what a listing only counts is asked for where something saved is not listed: still there, or not to be looked at, the sync fails to be made again; gone, or under a folder left out by name, it is left out and told", async () => {
	const miss = (path, why, isDir = false) => ({ path: `/workspace/${path}`, dir: isDir, why });
	const faults = Array.from({ length: 20 }, (_, i) => miss(`n/x${String(i).padStart(2, "0")}`, "fault"));
	const FAULT = { ok: false, error: { code: "invalid", message: "input/output error" } };
	for (const [name, { saved = "n/a", listed = false, missed = faults, stat, words, asks = ["n/a"] }] of Object.entries({
		"a fault": { stat: FAULT, words: "1 folder that files went from could not be looked at (invalid)" },
		"there after all": { stat: { ok: true, value: file("n/a") }, words: "something saved is still there and could not be listed" },
		"every saved path listed": { listed: true, asks: [] },
		"gone": { stat: NOT_THERE },
		"under a folder left out by name": { saved: "n/d/a", missed: [miss("n/d", "denied", true)], stat: DENIED, asks: [] },
	})) {
		const parents = [dir("n"), dir("n/d")];
		const { state, sink, client, sync } = overCap(sorted([...parents, file(saved)]));
		assert.equal((await sync.baseline()).ok, true, name);
		const { call } = client;
		const asked = [];
		client.call = async (method, params) => {
			if (method === "files.stat" && !asksInside(method, params)) asked.push(params.path.slice("/workspace/".length));
			if (method === "files.stat" && params.path === `/workspace/${saved}` && stat) return stat;
			const answer = await call(method, params);
			return method === "files.list" && params.path === "/workspace" ? { ok: true, value: { ...answer.value, missed: { entries: missed, more: 1 } } } : answer;
		};
		state.entries = sorted([...parents, ...(listed ? [file(saved)] : []), file("new")]);
		for (const made of ["the sync", "the next one"]) {
			asked.length = 0;
			const { ok, error } = await sync.sync();
			assert.equal(ok, false, `${name}, ${made}`);
			assert.deepEqual([error.code, error.unsaved?.unkept.count], words ? ["invalid", undefined] : ["refused", missed.length + 1], `${name}, ${made}: ${error.message}`);
			if (words) assert.ok(error.message.includes(`sent again at the next sync: ${words}`), error.message);
			assert.deepEqual(asked, asks, `${name}, ${made}`);
			assert.deepEqual(sink.calls.filter(([method]) => method !== "meta").map(([method, path]) => [method, path]), [["put", "new"]], `${name}, ${made}`);
		}
		assert.ok(sync.known().entries.some(([known]) => known === saved), `${name}: known as saved`);
	}
});

test("a folder shut between two pages of a listing: nothing it still holds is deleted from the saved copy", async () => {
	const { state, sink, client, sync } = overCap(sorted([...many("d", 1500), file("old")]));
	assert.equal((await sync.baseline()).ok, true);
	const { call } = client;
	state.entries = sorted([...state.entries, file("new")]);
	client.call = async (method, params) => {
		const answer = await call(method, params);
		if (method !== "files.list" || params.after === undefined) return answer;
		return { ok: true, value: { ...answer.value, entries: answer.value.entries.filter(({ path }) => !path.startsWith("/workspace/d/")), missed: { entries: [{ path: "/workspace/d", dir: true, why: "denied" }] } } };
	};
	const { error } = await sync.sync();
	assert.deepEqual([error?.code, error?.unsaved], ["denied", undefined]);
	assert.deepEqual(sink.calls.map(([method, path]) => [method, path]), [["put", "new"]]);
	assert.equal(sync.known().entries.filter(([path]) => path.startsWith("d/")).length, 1500);
});

test("a folder just pushed, an entry of which has a fault at the first listing: the start fails; with one its user can't read it stands, and that folder is left as it is saved", async () => {
	for (const why of ["fault", "denied"]) {
		const { state, sink, client, sync } = overCap(sorted([dir("n"), dir("n/bad", why === "fault" ? 0o755 : 0)]));
		const { call } = client;
		client.call = async (method, params) => {
			const answer = await call(method, params);
			return method === "files.list" ? { ok: true, value: { ...answer.value, missed: { entries: [{ path: "/workspace/n/bad", dir: true, why }] } } } : answer;
		};
		const start = await sync.baseline();
		if (why === "fault") {
			assert.deepEqual(start, { ok: false, error: { code: "invalid", message: "1 entry of the folder just pushed could not be listed" } });
			continue;
		}
		assert.equal(start.ok, true);
		state.entries = sorted([...state.entries, file("new")]);
		assert.deepEqual((await sync.sync()).error.unsaved.unkept, unkeptOf("unreadable", ["n/bad/"]));
		assert.deepEqual(sink.calls.filter(([method]) => method !== "meta").map(([method, path]) => [method, path]), [["put", "new"]]);
	}
});

test("a folder that held nothing saved and whose own listing fails another way fails the sync with that code, before anything is read, written or removed", async () => {
	for (const code of ["timeout", "unreachable"]) {
		const { state, sink, client, sync } = overCap(sorted([dir("was"), file("was/a"), file("old")]));
		assert.equal((await sync.baseline()).ok, true);
		const { call } = client;
		let fails = true;
		client.call = (method, params) => (method === "files.list" && params.path === "/workspace/n/own" ? (fails ? { ok: false, error: { code, message: "no answer" } } : { ok: true, value: { entries: [], truncated: false } }) : call(method, params));
		state.entries = sorted([dir("n"), dir("n/own", 0o700), ...many("n/src", 6), file("was")]);
		const { error } = await sync.sync();
		assert.deepEqual([error.code, error.message], [code, `1 folder that was listed with nothing in it could not be looked at (${code})`]);
		assert.deepEqual([sink.calls, state.reads, state.tars], [[], [], []]);
		fails = false;
		assert.equal((await sync.sync()).ok, true);
		assert.equal(written(sink).length, 7);
	}
});

test("a folder that can't be read at the depth a listing ends at is left out alone too, though its own listing is refused", async () => {
	const deep = Array.from({ length: 16 }, (_, i) => `d${i}`).join("/");
	const parents = Array.from({ length: 16 }, (_, i) => dir(deep.split("/").slice(0, i + 1).join("/")));
	const { state, sink, client, sync } = overCap([...parents, file(`${deep}/a`), file("old")]);
	const { call } = client;
	const shut = new Set();
	client.call = async (method, params) => {
		if (method !== "files.list") return call(method, params);
		if (shut.has(params.path)) return DENIED;
		const entries = state.entries.filter((one) => one.path.startsWith(`${params.path}/`) && one.path.slice(params.path.length + 1).split("/").length <= 16);
		return { ok: true, value: { entries, truncated: false } };
	};
	assert.equal((await sync.baseline()).ok, true);
	shut.add(`/workspace/${deep}`);
	state.entries = [...parents.slice(0, -1), dir(deep, 0o700), file(`${deep}/a`), file("n")];
	const named = unkeptOf("unreadable", [`${deep}/`]);
	assert.deepEqual((await sync.sync()).error.unsaved.unkept, named);
	assert.deepEqual([written(sink), written(sink, "remove")], [["n"], []]);
	// A baseline takes the folder without what is in it, and the next sync still says that it is not saved.
	assert.deepEqual(await sync.baseline(), { ok: true, value: undefined });
	assert.deepEqual((await sync.sync()).error.unsaved.unkept, named);
	// Nothing of it was ever saved: the rest is, and it is named all the same.
	const fresh = overCap([]);
	const own = fresh.client.call;
	fresh.client.call = (method, params) => (method === "files.list" ? client.call(method, params) : own(method, params));
	state.entries = [];
	assert.equal((await fresh.sync.baseline()).ok, true);
	fresh.state.entries = state.entries = [...parents.slice(0, -1), dir(deep, 0o700), file(`${deep}/a`), file("n")];
	assert.deepEqual((await fresh.sync.sync()).error.unsaved.unkept, named);
	assert.deepEqual([written(fresh.sink), written(fresh.sink, "mkdir")], [["n"], [parents.at(-2).path.slice("/workspace/".length)]]);
});

test("a listing the provider turns down is no folder its user can't read: the save fails with that answer and writes nothing", async () => {
	const deep = Array.from({ length: 16 }, (_, i) => `d${i}`).join("/");
	const parents = Array.from({ length: 16 }, (_, i) => dir(deep.split("/").slice(0, i + 1).join("/"), 0o700));
	for (const at of [deep, "own"]) for (const [what, stat] of [
		["every call of that moment is turned down", () => DENIED],
		["everybody may read the folder", (own) => ({ ok: true, value: { ...own, mode: 0o755 } })],
		["the next listing of it comes", (own, state) => ((state.denied = 0), { ok: true, value: own })],
	]) {
		const { state, sink, client, sync } = overCap([]);
		assert.equal((await sync.baseline()).ok, true);
		const { call } = client;
		state.denied = Number.POSITIVE_INFINITY;
		client.call = async (method, params) => {
			if (asksInside(method, params)) return NOT_THERE;
			if (method === "files.stat") return stat(state.entries.find((one) => one.path === params.path), state);
			if (method !== "files.list") return call(method, params);
			if (params.path === `/workspace/${at}` && state.denied-- > 0) return DENIED;
			return { ok: true, value: { entries: state.entries.filter((one) => one.path.startsWith(`${params.path}/`) && one.path.slice(params.path.length + 1).split("/").length <= 16), truncated: false } };
		};
		state.entries = [...parents, dir("own", 0o700), file("n")];
		const { ok, error } = await sync.sync();
		// A folder above the depth limit that lists on its own is empty, whatever a call before said.
		if (at === "own" && state.denied <= 0) assert.equal(ok, true, what);
		else assert.deepEqual([error?.code, error?.unsaved, sink.calls], ["denied", undefined, []], `${at}: ${what}`);
	}
});

test("a name that can't be kept ends no archive: the new folder above it is read as one, and its own bytes are passed over; where they are more than a window, the folder is read in parts", async () => {
	const body = tarOf([...Array.from({ length: 6 }, (_, i) => ({ name: `f${i}`, type: "file", mode: 0o644, body: Buffer.from("x") })), { name: "o\\dd", type: "file", mode: 0o644, body: Buffer.from("odd") }, { name: "z", type: "file", mode: 0o644, body: Buffer.from("x") }]);
	for (const [size, archives] of [[3, ["/workspace/n"]], [17 * 1024 * 1024, []]]) {
		const { state, sink, client, sync } = overCap([]);
		assert.equal((await sync.baseline()).ok, true);
		const { call } = client;
		client.call = async (method, params) => {
			if (method === "tar.pull.begin") return state.tars.push(params.path), { ok: true, value: { id: "one" } };
			if (method === "tar.pull.read") return { ok: true, value: { data: body.toString("base64"), eof: true } };
			return method === "tar.pull.end" ? { ok: true, value: {} } : call(method, params);
		};
		state.entries = sorted([dir("n"), ...Array.from({ length: 6 }, (_, i) => file(`n/f${i}`)), file("n/o\\dd", size), file("n/z")]);
		assert.deepEqual((await sync.sync()).error.unsaved.unkept, unkeptOf("name", ["n/o\\dd"]));
		assert.deepEqual(state.tars, archives);
		assert.deepEqual([written(sink).sort(), state.reads.length], [["n/f0", "n/f1", "n/f2", "n/f3", "n/f4", "n/f5", "n/z"], archives.length === 0 ? 7 : 0]);
	}
});

test("the baseline of a folder that holds such a name is taken without it: the next sync names it and saves the rest", async () => {
	const { state, sink, sync } = overCap([file("a\\b"), file("p")]);
	assert.deepEqual(await sync.baseline(), { ok: true, value: undefined });
	state.entries = [file("a\\b"), file("n"), file("p")];
	assert.deepEqual((await sync.sync()).error.unsaved.unkept, unkeptOf("name", ["a\\b"]));
	assert.deepEqual(written(sink), ["n"]);
});

test("while a name holds deletes back, a saved folder or file replaced by another kind stays as it was saved, its place named; one that held no file is replaced; the name mended, all are", async () => {
	const { state, sink, sync } = overCap(sorted([...many("was-dir", 2), file("was-file"), dir("empty")]));
	assert.equal((await sync.baseline()).ok, true);
	const put = sink.put;
	sink.put = async (path, body) => (path.startsWith("was-") ? { ok: false, error: { code: "timeout", message: "no answer" } } : put(path, body));
	const now = [file("was-dir"), dir("was-file"), file("was-file/in"), file("empty"), file("n")];
	state.entries = sorted([...now, file("a\\b")]);
	const { error } = await sync.sync();
	assert.deepEqual([written(sink, "remove"), written(sink).sort()], [["empty"], ["empty", "n"]]);
	assert.deepEqual(error.unsaved.unkept, { named: [["a\\b", false, "name"], ["was-dir", false, "folder"], ["was-file", true, "file"]].map(([path, dir, reason]) => ({ path, dir, reason })), count: 3, entries: 4 });
	assert.deepEqual(["was-dir", "was-file", "was-file/in", "empty", "n"].map((path) => error.unsaved.left(path)), [true, true, true, false, false]);
	sink.put = put;
	state.entries = sorted([...now, file("ab")]);
	assert.equal((await sync.sync()).ok, true);
	assert.deepEqual(written(sink, "remove").slice(1).sort(), ["was-dir", "was-dir/f000000", "was-dir/f000001", "was-file"]);
	assert.deepEqual(written(sink).slice(2).sort(), ["ab", "was-dir", "was-file/in"]);
});

test("a new folder that can't be read, found by its own listing alone, holds deletes and a replaced folder back as a name does", async () => {
	const { state, sink, client, sync } = overCap(sorted([...many("was-dir", 2), file("old")]));
	assert.equal((await sync.baseline()).ok, true);
	const { call } = client;
	client.call = (method, params) => (method === "files.list" && params.path === "/workspace/shut" ? DENIED : call(method, params));
	state.entries = sorted([file("was-dir"), dir("shut", 0o700), file("n")]);
	const { error } = await sync.sync();
	assert.deepEqual(error.unsaved.unkept, { named: [{ path: "shut", dir: true, reason: "unreadable" }, { path: "was-dir", dir: false, reason: "folder" }], count: 2, entries: 2 });
	assert.deepEqual([written(sink, "remove"), written(sink)], [[], ["n"]]);
	client.call = call;
	assert.equal((await sync.sync()).ok, true);
	assert.deepEqual([written(sink, "remove").sort(), written(sink)], [["old", "was-dir", "was-dir/f000000", "was-dir/f000001"], ["n", "was-dir"]]);
});

/** `client` where the computer's user may read the names in `shut` (paths of directories) and not enter them: each lists
 *  with nothing in it, and what is asked for under it is denied. */
const notEntered = (client, shut) => {
	const { call } = client;
	client.call = (method, params) => {
		if (method === "files.list" && shut.has(params.path)) return { ok: true, value: { entries: [], truncated: false } };
		if ([...shut].some((path) => params.path?.startsWith(`${path}/`))) return DENIED;
		return call(method, params);
	};
};

test("a folder its user may list and not enter is left out and named, its saved files kept, saved before or not; opened again, the next sync is whole", async () => {
	for (const mode of [0o644, 0o600]) {
		const { state, sink, client, sync } = overCap(sorted([dir("d"), file("d/a"), dir("d/in"), file("d/in/b"), file("old")]));
		assert.equal((await sync.baseline()).ok, true);
		const shut = new Set(["/workspace/d", "/workspace/new"]);
		notEntered(client, shut);
		state.entries = sorted([dir("d", mode), dir("new", mode), file("n")]);
		for (let times = 0; times < 2; times++) assert.deepEqual((await sync.sync()).error.unsaved.unkept, unkeptOf("unreadable", ["d/", "new/"]));
		assert.deepEqual([written(sink), written(sink, "remove"), written(sink, "mkdir")], [["n"], [], []]);
		shut.clear();
		state.entries = sorted([dir("d"), file("d/a"), dir("d/in"), file("d/in/b"), dir("new"), file("new/c"), file("n")]);
		assert.equal((await sync.sync()).ok, true);
		assert.deepEqual([written(sink), written(sink, "remove")], [["n", "new/c"], ["old"]]);
	}
});

test("a folder its user may list and not enter at the depth a listing ends at is left out and named too", async () => {
	const deep = Array.from({ length: 16 }, (_, i) => `d${i}`).join("/");
	const parents = (mode) => Array.from({ length: 16 }, (_, i) => dir(deep.split("/").slice(0, i + 1).join("/"), i === 15 ? mode : 0o755));
	const { state, sink, client, sync } = overCap([]);
	const { call } = client;
	client.call = async (method, params) => {
		if (method !== "files.list") return call(method, params);
		return { ok: true, value: { entries: state.entries.filter((one) => one.path.startsWith(`${params.path}/`) && one.path.slice(params.path.length + 1).split("/").length <= 16), truncated: false } };
	};
	state.entries = [...parents(0o755), file(`${deep}/a`)];
	assert.equal((await sync.baseline()).ok, true);
	notEntered(client, new Set([`/workspace/${deep}`]));
	state.entries = [...parents(0o644), file("n")];
	assert.deepEqual((await sync.sync()).error.unsaved.unkept, unkeptOf("unreadable", [`${deep}/`]));
	assert.deepEqual([written(sink), written(sink, "remove")], [["n"], []]);
});

test("a folder that shuts others out and holds nothing any more is emptied in the saved copy; a denial that is not its own fails the save", async () => {
	const { state, sink, client, sync } = overCap([dir("d", 0o700), file("d/a")]);
	assert.equal((await sync.baseline()).ok, true);
	state.entries = [dir("d", 0o700)];
	const { call } = client;
	client.call = (method, params) => (method === "files.stat" ? DENIED : call(method, params));
	const { error } = await sync.sync();
	assert.deepEqual([error.code, error.unsaved, sink.calls], ["denied", undefined, []]);
	client.call = call;
	assert.equal((await sync.sync()).ok, true);
	assert.deepEqual(written(sink, "remove"), ["d/a"]);
});

test("where the synced folder itself lists with nothing in it, it is looked at: one its user can't enter fails the save, one opened again is saved whole, one filled by then deletes nothing, one empty is emptied", async () => {
	const { state, sink, client, sync } = overCap([dir("d"), file("d/a")]);
	assert.equal((await sync.baseline()).ok, true);
	const { call } = client;
	const entries = [];
	let inside = DENIED;
	let lists = 0;
	client.call = (method, params) => {
		if (method === "files.list") return { ok: true, value: { entries: lists++ % 2 === 1 ? entries : [], truncated: false } };
		if (method === "files.stat" && params.path === "/workspace") return { ok: true, value: { type: "dir", size: 0, mode: 0o644, mtimeMs: 1 } };
		return asksInside(method, params) ? inside : call(method, params);
	};
	state.entries = [];
	const { code, message } = (await sync.sync()).error;
	assert.deepEqual([code, message, sink.calls], ["denied", "the run's folder itself can't be read by the computer's user, so this save wrote nothing: chmod u+rx it", []]);
	client.call = ((was) => (method, params) => {
		if (method === "files.list" && state.entries.length > 0) return call(method, params);
		return was(method, params);
	})(client.call);
	state.entries = [dir("d"), file("d/a"), file("n")];
	assert.equal((await sync.sync()).ok, true, "opened again");
	assert.deepEqual(sink.calls, [["put", "n", "x"]]);
	state.entries = [dir("d"), file("d/a")];
	assert.equal((await sync.sync()).ok, true);
	sink.calls.length = 0;
	state.entries = [];
	inside = NOT_THERE;
	lists = 0;
	entries.push(file("d/a"));
	assert.equal((await sync.sync()).ok, true);
	assert.deepEqual(sink.calls, []);
	entries.length = lists = 0;
	assert.equal((await sync.sync()).ok, true);
	assert.deepEqual(written(sink, "remove"), ["d/a", "d"]);
});

test("a folder listed with nothing in it that holds files by the time it is looked at has none of its saved files deleted", async () => {
	for (const mode of [0o755, 0o700]) {
		const { state, sink, client, sync } = overCap([dir("d", mode), file("d/a"), file("d/b"), file("old")]);
		assert.equal((await sync.baseline()).ok, true);
		const { call } = client;
		client.call = (method, params) => (method === "files.list" && params.path === "/workspace/d" ? { ok: true, value: { entries: [file("d/a"), file("d/c")], truncated: false } } : call(method, params));
		state.entries = [dir("d", mode), file("n")];
		assert.equal((await sync.sync()).ok, true);
		assert.deepEqual(sink.calls, [["put", "n", "x"]], "nothing deleted, nor the folder made anew");
		client.call = call;
		state.entries = [dir("d", mode), file("d/a"), file("d/c"), file("n")];
		assert.equal((await sync.sync()).ok, true);
		assert.deepEqual([written(sink), written(sink, "remove").sort()], [["n", "d/c"], ["d/b", "old"]]);
	}
});

test("a folder that holds only a link is read as one that holds something: the file the link replaced is deleted, links are saved, there and elsewhere after, at a sync and at the last", async () => {
	for (const last of [false, true])
		for (const mode of [0o755, 0o700]) {
			const { state, sink, client, sync } = overCap([dir("d", mode), file("d/a"), file("k")]);
			const links = () => sink.calls.findLast(([call]) => call === "meta")?.[1].links;
			assert.equal((await sync.baseline()).ok, true);
			state.entries = [dir("d", mode), link("d/a", "../k"), file("k")];
			assert.deepEqual([(await sync.sync({ last })).ok, written(sink, "mkdir"), written(sink, "remove"), links()], [true, ["d"], ["d/a"], { "d/a": "../k" }]);
			// The save after it asks nothing more of the folder: the file it held is known to be gone.
			const { call } = client;
			const asked = [];
			client.call = (method, params) => (asked.push(`${method} ${params.path}`), call(method, params));
			state.entries = [...state.entries, link("l", "k")];
			assert.deepEqual([(await sync.sync({ last })).ok, written(sink, "mkdir"), written(sink, "remove"), links()], [true, ["d"], ["d/a"], { "d/a": "../k", l: "k" }]);
			assert.deepEqual(asked, ["files.list /workspace"]);
		}
});

test("a folder that is shut once its link was listed has nothing of it deleted; opened again, what went is", async () => {
	const { state, sink, client, sync } = overCap([dir("d"), file("d/a"), file("d/b"), link("d/l", "a")]);
	assert.equal((await sync.baseline()).ok, true);
	const { call } = client;
	client.call = (method, params) => (method === "files.stat" && params.path.startsWith("/workspace/d/") ? DENIED : call(method, params));
	state.entries = [dir("d"), link("d/l", "a")];
	assert.deepEqual([(await sync.sync({ last: true })).error.changing, written(sink, "remove")], [true, []]);
	client.call = call;
	state.entries = [dir("d"), file("d/a"), link("d/l", "a")];
	assert.deepEqual([(await sync.sync()).ok, written(sink, "remove")], [true, ["d/b"]]);
});

test("a folder left with a name no sink takes alone was read: the save names it, at a sync and at the last, and is not still changing", async () => {
	for (const last of [false, true]) {
		const { state, sink, sync } = overCap([dir("d", 0o700), file("d/a")]);
		assert.equal((await sync.baseline()).ok, true);
		state.entries = [dir("d", 0o700), file("d/a\\b"), file("n")];
		const { error } = await sync.sync({ last });
		assert.deepEqual([error.changing, error.unsaved.unkept, written(sink), written(sink, "remove")], [undefined, unkeptOf("name", ["d/a\\b"]), ["n"], []]);
	}
});

test("at the last sync a folder filled between its two listings is synced once more: its new files are saved; one still being filled then is said, and nothing is deleted", async () => {
	for (const settles of [true, false]) {
		const { state, sink, client, sync } = overCap([dir("d"), file("d/a"), file("d/b"), file("old")]);
		assert.equal((await sync.baseline()).ok, true);
		const { call } = client;
		const now = [file("d/a"), file("d/c")];
		let looks = 0;
		client.call = (method, params) => {
			if (method !== "files.list" || params.path !== "/workspace/d") return call(method, params);
			looks++;
			if (settles) state.entries = [dir("d"), ...now, file("n")];
			return { ok: true, value: { entries: now, truncated: false } };
		};
		state.entries = [dir("d"), file("n")];
		const { ok, error } = await sync.sync({ last: true });
		if (settles) assert.deepEqual([ok, looks, written(sink), written(sink, "remove").sort()], [true, 1, ["n", "d/c"], ["d/b", "old"]]);
		else assert.deepEqual([looks, error.code, error.changing, error.unsaved, error.message, written(sink), written(sink, "remove")], [2, "refused", true, undefined, "a folder was still changing at the last save, so files in it may be missing", ["n"], []]);
	}
});

test("a folder that held files is asked for whatever mode its listing gave: one shut by then is left out and named, and nothing of it is deleted", async () => {
	const { state, sink, client, sync } = overCap([dir("d"), file("d/a")]);
	assert.equal((await sync.baseline()).ok, true);
	notEntered(client, new Set(["/workspace/d"]));
	const { call } = client;
	client.call = (method, params) => (method === "files.stat" && params.path === "/workspace/d" ? { ok: true, value: dir("d", 0o644) } : call(method, params));
	state.entries = [dir("d", 0o755), file("n")];
	assert.deepEqual((await sync.sync()).error.unsaved.unkept, unkeptOf("unreadable", ["d/"]));
	assert.deepEqual([written(sink), written(sink, "remove")], [["n"], []]);
});

test("before anything is deleted, one of what a listing has no more is asked for in each folder still there: where it can't be told to be gone nothing is deleted, a folder gone whole is asked for once", async () => {
	for (const at of ["d/", ""]) {
		const [a, b, c] = ["a", "b", "c"].map((name) => file(`${at}${name}`));
		const above = at === "" ? [] : [dir("d")];
		for (const [answer, code, gone] of [
			[DENIED, undefined, false],
			[{ ok: true, value: c }, undefined, false],
			[NOT_THERE, undefined, true],
			[{ ok: false, error: { code: "not_dir", message: "not a directory" } }, undefined, true],
			[{ ok: true, value: { ...c, type: "other" } }, undefined, true],
			[{ ok: false, error: { code: "unreachable", message: `${c.path}: no answer` } }, "unreachable", false],
		]) {
			const { state, sink, client, sync } = overCap([...above, a, b, c]);
			assert.equal((await sync.baseline()).ok, true);
			const { call } = client;
			const asked = [];
			client.call = (method, params) => (method === "files.stat" ? (asked.push(params.path), answer) : call(method, params));
			state.entries = [...above, a, file("n")];
			const { error } = await sync.sync();
			assert.equal(error?.code, code);
			if (code !== undefined) assert.ok(error.message.endsWith(": 1 folder that files went from could not be looked at (unreachable)"), error.message);
			assert.deepEqual([asked, written(sink), written(sink, "remove").sort()], [[c.path], ["n"], gone ? [`${at}b`, `${at}c`] : []]);
			client.call = call;
			assert.equal((await sync.sync()).ok, true);
			assert.deepEqual(written(sink, "remove").sort(), [`${at}b`, `${at}c`], "gone by the next one");
		}
	}
	// Of three, the second is gone and the third only passed over: the last in the listing's order is the one asked for.
	for (const [second, third] of [["b", "c"], ["\uffee", "\u{1f600}"]]) {
		const { state, sink, client, sync } = overCap([dir("d"), file("d/a"), file(`d/${third}`), file(`d/${second}`)]);
		assert.equal((await sync.baseline()).ok, true);
		const { call } = client;
		client.call = (method, params) => (method === "files.stat" && params.path === `/workspace/d/${third}` ? { ok: true, value: file(`d/${third}`) } : call(method, params));
		state.entries = [dir("d"), file("d/a")];
		assert.equal((await sync.sync()).ok, true);
		assert.deepEqual(sink.calls, []);
	}
	const { state, sink, client, sync } = overCap([dir("d"), file("d/a"), dir("d/in"), file("d/in/b"), file("k")]);
	assert.equal((await sync.baseline()).ok, true);
	const { call } = client;
	const asked = [];
	client.call = (method, params) => {
		if (method === "files.stat") asked.push(params.path);
		return call(method, params);
	};
	state.entries = [file("k")];
	assert.equal((await sync.sync()).ok, true);
	assert.deepEqual([asked, written(sink, "remove").sort()], [["/workspace/d"], ["d", "d/a", "d/in", "d/in/b"]]);
});

test("a saved folder a link stands for now is not asked for through the link: its files are deleted, whatever the link leads to, by a sync that took the sink's own list too, however deep they are", async () => {
	for (const [at, held] of [
		["d/a", undefined],
		["d/a", [["d", "dir"], ["d/a", "file"]]],
		["d/a", [["d/a", "file"]]],
		["d/in/a", undefined],
		["d/in/a", [["d", "dir"], ["d/in", "dir"], ["d/in/a", "file"]]],
		["d/in/a", [["d/in/a", "file"]]],
	]) {
		const { state, sink, client, sync } = overCap([dir("d"), ...(at === "d/a" ? [] : [dir("d/in")]), file(at)]);
		if (held === undefined) assert.equal((await sync.baseline()).ok, true);
		else sync.adopt(held, { modes: {}, links: {} });
		const { call } = client;
		const asked = [];
		client.call = (method, params) => {
			if (method === "files.stat") asked.push(params.path);
			return method === "files.stat" && params.path.startsWith("/workspace/d/") ? { ok: true, value: file(at) } : call(method, params);
		};
		state.entries = [link("d", "other"), dir("other"), file("other/a")];
		assert.equal((await sync.sync()).ok, true);
		assert.deepEqual([asked, written(sink), written(sink, "remove").includes(at)], [[], ["other/a"], true], JSON.stringify([at, held]));
		assert.deepEqual(sink.calls.at(-1), ["meta", { modes: {}, links: { d: "other" } }]);
	}
});

test("a saved file whose folder is in no list, neither the sink's nor the computer's, is asked for before it is deleted", async () => {
	for (const at of ["x", "x/y"]) for (const [answer, gone] of [[DENIED, false], [{ ok: true, value: file(`${at}/b`) }, false], [NOT_THERE, true]]) {
		const { state, sink, client, sync } = overCap([file("k")]);
		sync.adopt([["k", "file"], [`${at}/a`, "file"], [`${at}/b`, "file"]], { modes: {}, links: {} });
		const { call } = client;
		const asked = [];
		client.call = (method, params) => (method === "files.stat" ? (asked.push(params.path), answer) : call(method, params));
		state.entries = [file("k")];
		assert.equal((await sync.sync()).ok, true);
		assert.deepEqual([asked, written(sink), written(sink, "remove").sort()], [[`/workspace/${at}/b`], ["k"], gone ? [`${at}/a`, `${at}/b`] : []]);
	}
});

test("a last sync stopped before it is made once more says that files may be missing", async () => {
	const { state, sink, client, sync } = overCap([file("a"), file("b")]);
	assert.equal((await sync.baseline()).ok, true);
	const { call } = client;
	const stop = new AbortController();
	let lists = 0;
	client.call = (method, params) => {
		if (method === "files.list") lists++;
		if (method !== "files.stat") return call(method, params);
		stop.abort();
		return { ok: true, value: file("b") };
	};
	state.entries = [file("a")];
	const { error } = await sync.sync({ last: true, signal: stop.signal });
	assert.deepEqual([error?.code, error?.message, lists, sink.calls], ["refused", "a folder was still changing at the last save, so files in it may be missing", 1, []]);
});

test("at the last sync a listing that passed over a file still there is made once more", async () => {
	const { state, sink, client, sync } = overCap([file("a"), file("b")]);
	assert.equal((await sync.baseline()).ok, true);
	const { call } = client;
	client.call = (method, params) => {
		if (method === "files.stat") state.entries = [file("a"), file("b"), file("c")];
		return call(method, params);
	};
	state.entries = [file("a")];
	assert.equal((await sync.sync({ last: true })).ok, true);
	assert.deepEqual([written(sink), written(sink, "remove")], [["c"], []]);
});

test("a folder that holds a socket alone is empty, the synced folder itself too: the deletes go; a name no sink takes is something it holds", async () => {
	const other = (path) => ({ ...file(path), type: "other" });
	for (const [left, gone] of [[[dir("d"), other("d/s")], ["d/a"]], [[other("s")], ["d/a", "d"]]]) {
		const { state, sink, client, sync } = overCap([dir("d"), file("d/a")]);
		assert.equal((await sync.baseline()).ok, true);
		state.entries = left;
		const { call } = client;
		client.call = (method, params) => (method === "files.stat" && params.path === "/workspace" ? { ok: true, value: dir("") } : call(method, params));
		assert.equal((await sync.sync()).ok, true);
		assert.deepEqual(written(sink, "remove"), gone);
	}
	const { state, sink, client, sync } = overCap([dir("d"), file("d/a")]);
	assert.equal((await sync.baseline()).ok, true);
	const { call } = client;
	client.call = (method, params) => (method === "files.list" && params.path === "/workspace/d" ? { ok: true, value: { entries: [file("d/a\\b")], truncated: false } } : call(method, params));
	state.entries = [dir("d")];
	assert.equal((await sync.sync()).ok, true);
	assert.deepEqual(sink.calls, []);
});

test("the last sync looks at the synced folder itself where nothing was ever saved of it too: one its user can't enter is said", async () => {
	const { client, sync } = overCap([]);
	assert.equal((await sync.baseline()).ok, true);
	const { call } = client;
	client.call = (method, params) => {
		if (asksInside(method, params)) return DENIED;
		return method === "files.stat" ? { ok: true, value: dir("", 0o644) } : call(method, params);
	};
	assert.equal((await sync.sync()).ok, true);
	assert.equal((await sync.sync({ last: true })).error.code, "denied");
	client.call = call;
	assert.equal((await sync.sync({ last: true })).ok, true);
});

test("a saved folder that holds links alone keeps them too where another kind stands in its place while an entry is left out", async () => {
	const { state, sink, sync } = overCap([dir("bin"), link("bin/go", "../run")]);
	assert.equal((await sync.baseline()).ok, true);
	state.entries = [file("a\\b"), file("bin")];
	assert.deepEqual((await sync.sync()).error.unsaved.unkept, { named: [{ path: "a\\b", dir: false, reason: "name" }, { path: "bin", dir: false, reason: "folder" }], count: 2, entries: 2 });
	assert.deepEqual(sink.calls, []);
	state.entries = [file("bin")];
	assert.equal((await sync.sync()).ok, true);
	assert.deepEqual([written(sink, "remove"), written(sink), sink.calls.at(-1)], [["bin"], ["bin"], ["meta", { modes: {}, links: {} }]]);
});

test("a path outside the synced folder still refuses the whole sync, a backslash in it or not", async () => {
	for (const path of ["/etc/passwd", "/workspace/../etc/passwd", "/workspace/../a\\b", "/workspace//a", "/workspace/a\\b/../../../x"]) {
		const { state, sink, sync } = overCap([]);
		assert.equal((await sync.baseline()).ok, true);
		state.entries = [{ ...file("x"), path }, file("n")];
		const synced = await sync.sync();
		assert.deepEqual([synced.ok, synced.error.code, synced.error.unsaved], [false, "refused", undefined], path);
		assert.deepEqual(sink.calls, [], path);
	}
});

test("such a name in a folder over the entry cap: what fits is saved, both are said, and nothing is deleted", async () => {
	const { state, sink, sync } = overCap([file("old")]);
	assert.equal((await sync.baseline()).ok, true);
	state.entries = sorted([...many("deps", SYNC_MAX_ENTRIES + 1), file("report.md"), file("a\\b")]);
	const { code, message, unsaved } = (await sync.sync()).error;
	assert.deepEqual([written(sink), written(sink, "remove")], [["report.md"], []]);
	assert.equal(code, "limit");
	assert.match(message, /more than 20000, .* not saved: deps\/ \(20002 entries, /);
	assert.ok(message.endsWith("; not saved: 1 entry that can't be kept. The rest is saved"), message);
	assert.deepEqual([unsaved.leftEntries, unsaved.unkept], [SYNC_MAX_ENTRIES + 2, unkeptOf("name", ["a\\b"])]);
	assert.deepEqual(["a\\b", "deps/f000001", "report.md"].map((path) => unsaved.left(path)), [true, true, false]);
});

test("while a name holds deletes back, what the sink holds stays under the entry cap: a large folder moved beside it waits, and lands once the name is mended", async () => {
	const { state, sink, sync } = overCap(many("a", 12_000));
	assert.equal((await sync.baseline()).ok, true);
	state.entries = sorted([...many("b", 12_000), file("n"), file("x\\y")]);
	const { code, message } = (await sync.sync()).error;
	assert.deepEqual([written(sink), written(sink, "remove")], [["n"], []]);
	assert.equal(code, "limit");
	assert.match(message, /^with the files deleted since, which the saved copy keeps for now, the run's folder holds more than 20000 entries or \d+ bytes, .* not saved: b\/ \(12001 entries, /);
	state.entries = sorted([...many("b", 12_000), file("n")]);
	assert.equal((await sync.sync()).ok, true);
	assert.deepEqual([written(sink).length, written(sink, "remove").length], [12_001, 12_001]);
});

test("a folder its user can't read is left out alone, its saved files and its mode kept, whatever else changed; a call that fails another way fails the sync", async () => {
	const { state, sink, client, sync } = overCap([dir("d"), file("d/a"), file("old")]);
	assert.equal((await sync.baseline()).ok, true);
	const { call } = client;
	let answer = DENIED.error;
	client.call = (method, params) => (method === "files.list" && params.path === "/workspace/d" ? { ok: false, error: answer } : call(method, params));
	state.entries = [dir("d", 0), { ...file("n"), mode: 0o755 }];
	const synced = await sync.sync();
	assert.deepEqual(synced.error.unsaved.unkept, unkeptOf("unreadable", ["d/"]));
	assert.deepEqual(sink.calls, [["put", "n", "x"], ["meta", { modes: { n: 0o755 }, links: {} }]]);
	assert.deepEqual(["d", "d/new", "n"].map((path) => synced.error.unsaved.left(path)), [true, true, false]);
	answer = { code: "unreachable", message: "the computer is away" };
	state.entries.push(file("o"));
	const away = await sync.sync();
	assert.deepEqual([away.error.code, away.error.unsaved], ["unreachable", undefined], "no word on the folder's mode");
	assert.equal(sink.calls.length, 2);
});

test("a chmod survives a later save that cannot list the folder and changes another mode", async () => {
	const state = { entries: [dir("d"), file("d/keep"), file("d/run"), file("other")] };
	const sink = fakeSink();
	const sync = new FolderSync(scripted(state), sink);
	assert.equal((await sync.baseline()).ok, true);
	state.entries[2].mode = 0o755;
	assert.deepEqual(await sync.sync(), { ok: true, value: { put: 0, mkdir: 0, removed: 0, meta: true } });
	assert.deepEqual(sink.calls, [["meta", { modes: { "d/run": 0o755 }, links: {} }]]);

	const other = { ...file("other"), mode: 0o600 };
	state.entries = [dir("d", 0), other];
	state.unreadable = ["/workspace/d"];
	assert.deepEqual((await sync.sync()).error.unsaved.unkept, unkeptOf("unreadable", ["d/"]));
	assert.deepEqual(sink.calls.slice(1), [["meta", { modes: { "d/run": 0o755, other: 0o600 }, links: {} }]]);

	state.unreadable = [];
	state.entries = [dir("d"), file("d/keep"), other];
	assert.deepEqual(await sync.sync(), { ok: true, value: { put: 0, mkdir: 0, removed: 1, meta: true } });
	assert.deepEqual(sink.calls.slice(2), [["remove", "d/run", "file"], ["meta", { modes: { other: 0o600 }, links: {} }]]);
});

test("a resumed manifest catches up when the record already has the listed modes", async () => {
	const state = { entries: [dir("d", 0o700), { ...file("d/run"), mode: 0o755 }] };
	const sink = fakeSink();
	const sync = new FolderSync(scripted(state), sink);
	assert.equal((await sync.baseline()).ok, true);
	const saved = sync.known();
	sync.resume({ ...saved, entries: saved.entries.map(([path, entry]) => [path, { ...entry, mode: 0o644 }]) });
	assert.deepEqual(await sync.sync(), { ok: true, value: { put: 0, mkdir: 0, removed: 0, meta: false } });
	assert.deepEqual(sync.known(), saved);
	assert.deepEqual(sink.calls, []);
});

test("a chmod on a skipped file leaves its saved mode intact when its folder later cannot be listed", async () => {
	const state = { entries: [dir("d"), { ...file("d/run"), mode: 0o700 }] };
	const sink = slowSink(new Set(["d/run"]));
	const sync = new FolderSync(scripted(state), sink);
	assert.equal((await sync.baseline()).ok, true);
	state.entries[1].mtimeMs++;
	assert.deepEqual(await sync.sync(), notSaved(["d/run"], { found: true }));
	state.entries[1].mode = 0o755;
	state.entries.push(link("latest", "d/run"));
	assert.deepEqual(await sync.sync(), notSaved(["d/run"], { links: true }));
	assert.deepEqual(sink.checks, ["d/run"]);
	assert.deepEqual(sink.calls, [["meta", { modes: { "d/run": 0o700 }, links: { latest: "d/run" } }]]);

	state.entries = [dir("d", 0), link("latest", "d")];
	state.unreadable = ["/workspace/d"];
	assert.deepEqual((await sync.sync()).error.unsaved.unkept, unkeptOf("unreadable", ["d/"]));
	assert.deepEqual(sink.calls.slice(1), [["meta", { modes: { "d/run": 0o700 }, links: { latest: "d" } }]]);
});

for (const change of ["mode alone", "bytes and mode"]) {
	test(`a failed modes write leaves the previous mode in the manifest until the retry succeeds (${change})`, async () => {
		const state = { entries: [file("run")] };
		const sink = fakeSink();
		const sync = new FolderSync(scripted(state), sink);
		assert.equal((await sync.baseline()).ok, true);
		const before = sync.known();
		state.entries[0].mode = 0o755;
		if (change === "bytes and mode") state.entries[0].mtimeMs++;
		const write = sink.meta;
		sink.meta = async () => ({ ok: false, error: { code: "unreachable", message: "the store is down" } });
		assert.equal((await sync.sync()).error.code, "unreachable");
		assert.equal(sync.known().meta, before.meta);
		assert.equal(new Map(sync.known().entries).get("run").mode, 0o644);
		assert.deepEqual(sink.calls, change === "bytes and mode" ? [["put", "run", "A"]] : []);
		sink.meta = write;
		assert.deepEqual(await sync.sync(), { ok: true, value: { put: 0, mkdir: 0, removed: 0, meta: true } });
		assert.deepEqual(sink.calls.at(-1), ["meta", { modes: { run: 0o755 }, links: {} }]);
		assert.equal(new Map(sync.known().entries).get("run").mode, 0o755);
	});
}

test("after adopt without a readable record the modes wait for a complete listing", async () => {
	const state = { entries: [dir("d", 0)], unreadable: ["/workspace/d"] };
	const sink = fakeSink();
	const sync = new FolderSync(scripted(state), sink);
	sync.adopt([["d", "dir"], ["d/run", "file", 1]]);
	assert.deepEqual((await sync.sync()).error.unsaved.unkept, unkeptOf("unreadable", ["d/"]));
	assert.deepEqual(sink.calls, []);
	state.unreadable = [];
	state.entries = [dir("d"), { ...file("d/run"), mode: 0o755 }];
	assert.equal((await sync.sync()).ok, true);
	assert.deepEqual(sink.calls, [["put", "d/run", "A"], ["meta", { modes: { "d/run": 0o755 }, links: {} }]]);
});

test("a link replacing a saved folder waits with its program and modes intact while another folder is unreadable", async () => {
	const state = { entries: [dir("bin", 0o700), { ...file("bin/run"), mode: 0o755 }, dir("d")] };
	const sink = fakeSink();
	const sync = new FolderSync(scripted(state), sink);
	assert.equal((await sync.baseline()).ok, true);
	const saved = sync.known();
	state.entries = [link("bin", "d"), dir("d", 0)];
	state.unreadable = ["/workspace/d"];
	const { error } = await sync.sync();
	assert.ok(error.unsaved.left("bin/run"));
	assert.ok(error.unsaved.left("d"));
	assert.deepEqual(sync.known(), saved);
	assert.deepEqual(sink.calls, []);
});

test("a complete listing drops a deleted program from the modes", async () => {
	const state = { entries: [file("keep"), { ...file("run"), mode: 0o755 }] };
	const sink = fakeSink();
	const sync = new FolderSync(scripted(state), sink);
	assert.equal((await sync.baseline()).ok, true);
	state.entries = [file("keep")];
	assert.equal((await sync.sync()).ok, true);
	assert.deepEqual(sink.calls, [["remove", "run", "file"], ["meta", { modes: {}, links: {} }]]);
});

test("over the byte cap: the same, by size; a saved file grown past what is left keeps its saved version", async () => {
	const { state, sink, sync } = overCap([file("log.txt", 10), file("old.txt", 10)]);
	assert.equal((await sync.baseline()).ok, true);
	state.entries = sorted([{ ...file("log.txt", SYNC_MAX_BYTES), mtimeMs: 9 }, { ...file("old.txt", 1), mtimeMs: 9 }, file("new.txt", 1), dir("video"), file("video/a", SYNC_MAX_BYTES)]);
	const synced = await sync.sync();
	assert.deepEqual(written(sink).sort(), ["new.txt", "old.txt"]);
	assert.equal(synced.error.code, "limit");
	assert.match(synced.error.message, /^the run's folder holds \d+ bytes, more than \d+, the most a synced folder holds, so this is not saved: /);
	assert.match(synced.error.message, /1 file at the top of the folder \(2\.0 GiB\)/);
	assert.match(synced.error.message, /video\//);
	assert.doesNotMatch(synced.error.message, /log\.txt|video\/a/);
});

test("over the byte cap after adopt: what the sink holds counts with the size it was given, so the sink never passes the cap", async () => {
	const { state, sink, sync } = overCap([file("old.txt", 3), file("small.txt", 2), file("new.txt", 10), dir("video"), file("video/a", SYNC_MAX_BYTES)].sort((a, b) => (a.path < b.path ? -1 : 1)));
	state.entries = sorted(state.entries);
	sync.adopt([["gone.bin", "file", SYNC_MAX_BYTES - 5], ["old.txt", "file", 3]]);
	const synced = await sync.sync();
	assert.equal(synced.error.code, "limit");
	assert.deepEqual(written(sink).sort(), ["old.txt", "small.txt"], "2 bytes of room: the 10 new ones wait");
	assert.match(synced.error.message, /1 file at the top of the folder/);
});

test("over the cap after adopt with the sink's modes and links: a new script and a new link are recorded, and what stays out or is gone keeps what the sink had", async () => {
	const link = (path, target) => ({ path: `/workspace/${path}`, type: "symlink", size: 0, mtimeMs: 1, mode: 0o777, target });
	const { state, sink, sync } = overCap([]);
	state.entries = sorted([{ ...file("run.sh", 1), mode: 0o755 }, link("latest", "run.sh"), file("old.sh", 1), dir("deps"), ...many("deps", 20_001)]);
	sync.adopt([["old.sh", "file", 1], ["gone.sh", "file", 1], ["plain", "file", 1]], { modes: { "gone.sh": 0o700, "old.sh": 0o755 }, links: { was: "gone.sh" } });
	assert.equal((await sync.sync()).error.code, "limit");
	const metas = sink.calls.filter(([op]) => op === "meta").map((call) => call[1]);
	assert.deepEqual(metas.at(-1), { modes: { "gone.sh": 0o700, "run.sh": 0o755 }, links: { latest: "run.sh", was: "gone.sh" } });
});

test("past the most a sync lists, it fails and writes nothing, never held whole", async () => {
	const page = { entries: Array.from({ length: 1000 }, (_, i) => file(`f${i}`)), truncated: true };
	const client = listing(() => page);
	const sink = fakeSink();
	const sync = new FolderSync(client, sink);
	assert.equal((await sync.sync()).error.code, "limit");
	assert.deepEqual(sink.calls, []);
	assert.ok(client.calls.length <= 103, `${client.calls.length} pages asked for`);
});

/** A computer that holds `files` (path to bytes) and gives their tars in pieces, each call after a turn of the loop.
 *  `most`: the pulls open at once at the most, `pulled`: the paths pulled, `alone`: those read by files.read, `exec`: its exec.run, `cutAt`: from this read on every call fails. */
const pulling = (files) => {
	const seen = { most: 0, pulled: [], alone: [], reads: 0, cutAt: Number.POSITIVE_INFINITY, exec: () => ({ ok: false, error: { code: "unsupported", message: "exec.run" } }) };
	const open = new Map();
	const dirs = new Set();
	for (const path of files.keys()) for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1)) dirs.add(path.slice(0, at));
	const entries = [...[...dirs].map((path) => dir(path)), ...[...files].map(([path, body]) => file(path, body.length))].sort((a, b) => (a.path < b.path ? -1 : 1));
	seen.entries = entries;
	const client = {
		async call(method, params, options) {
			await new Promise((resolve) => setImmediate(resolve));
			if (method === "files.list") return { ok: true, value: { entries, truncated: false } };
			if (seen.reads >= seen.cutAt) return { ok: false, error: { code: "gone", message: "the line was cut" } };
			if (method === "tar.pull.begin") {
				const under = params.path.slice("/workspace/".length);
				const one = files.get(under);
				const body = tarOf(one ? [{ name: under.split("/").at(-1), type: "file", mode: 0o644, body: one }] : [...files].filter(([path]) => path.startsWith(`${under}/`)).map(([path, bytes]) => ({ name: path.slice(under.length + 1), type: "file", mode: 0o644, body: bytes })));
				const id = `pull-${seen.pulled.push(under)}`;
				open.set(id, { body, at: 0 });
				seen.most = Math.max(seen.most, open.size);
				return { ok: true, value: { id } };
			}
			if (method === "tar.pull.read") {
				seen.reads++;
				seen.onRead?.();
				const pull = open.get(params.id);
				const data = pull.body.subarray(pull.at, (pull.at += MAX_CHUNK_BYTES));
				return { ok: true, value: { data: data.toString("base64"), eof: pull.at >= pull.body.length } };
			}
			if (method === "tar.pull.end") return open.delete(params.id), { ok: true, value: {} };
			if (method === "exec.run") return seen.exec(params, options);
			if (method === "files.read") {
				seen.alone.push(params.path.slice("/workspace/".length));
				const body = files.get(params.path.slice("/workspace/".length));
				return { ok: true, value: { data: body.toString("base64"), size: body.length, eof: true } };
			}
			return { ok: false, error: { code: "not_found", message: method } };
		},
		close() {},
	};
	return { client, seen };
};
/** A sink that keeps each file's bytes and counts its puts. */
const keeping = () => {
	const kept = new Map();
	const puts = new Map();
	const done = async () => ({ ok: true, value: undefined });
	return { kept, puts, put: async (path, body) => (kept.set(path, Buffer.from(body)), puts.set(path, (puts.get(path) ?? 0) + 1), { ok: true, value: undefined }), mkdir: done, remove: done, meta: done };
};
/** `packages` directories of a project, each of `each` files of `size` bytes in two directories, and two files beside them. */
const project = (packages, each, size) => {
	const files = new Map([["repo/README.md", Buffer.from("read me\n")], ["repo/deps/lock.json", Buffer.alloc(3000, "l")]]);
	for (let p = 0; p < packages; p++) for (let f = 0; f < each; f++) files.set(`repo/deps/package-${p}/${f % 2 ? "dist" : "src"}/f${f}.js`, Buffer.alloc(size, `${p}:${f};`));
	return files;
};
const sameFiles = (sink, files) => {
	assert.deepEqual([...sink.kept.keys()].sort(), [...files.keys()].sort());
	for (const [path, body] of files) assert.ok(sink.kept.get(path).equals(body), path);
};

test("a large new folder is pulled as several tars at once, cut at its directories: every file lands once, whole", async () => {
	const files = project(24, 20, 60_000);
	const { client, seen } = pulling(files);
	const sink = keeping();
	const sync = new FolderSync(client, sink);
	assert.equal((await sync.sync()).ok, true);
	sameFiles(sink, files);
	assert.deepEqual([...sink.puts.values()].filter((n) => n !== 1), []);
	assert.equal(seen.most, 4, "pulls at once");
	for (const one of seen.pulled) assert.ok(!seen.pulled.some((other) => other.startsWith(`${one}/`)), `${one} is pulled, and so is something under it`);
});

test("large files beside each other in a cut folder are pulled four at once too, those of no directory of their own among them", async () => {
	const files = new Map(Array.from({ length: 12 }, (_, i) => [`data/f${i}.bin`, Buffer.alloc(1024 * 1024, `${i};`)]));
	const { client, seen } = pulling(files);
	const sink = keeping();
	assert.equal((await new FolderSync(client, sink).sync()).ok, true);
	sameFiles(sink, files);
	assert.deepEqual([seen.pulled.length, seen.most], [12, 4]);
});

test("a large new folder with every file in one directory, in very many small ones, or with most of it in one file, is one tar", async () => {
	for (const [files, tar] of [[new Map(Array.from({ length: 400 }, (_, i) => [`flat/f${i}.js`, Buffer.alloc(40_000, `${i};`)])), "flat"], [project(900, 2, 9000), "repo"], [new Map([["t/big.bin", Buffer.alloc(12_000_000, "b")], ["t/a/small", Buffer.from("s")], ["t/b/small", Buffer.from("s")]]), "t"]]) {
		const { client, seen } = pulling(files);
		const sink = keeping();
		assert.equal((await new FolderSync(client, sink).sync()).ok, true);
		sameFiles(sink, files);
		assert.deepEqual(seen.pulled, [tar]);
	}
});

test("a large new folder whose line is cut again and again, or whose sync is stopped in the middle: what came whole is saved, nothing of a file cut short is, and the next sync brings what is missing alone", async () => {
	for (const stop of ["cut", "aborted"]) {
		const files = project(24, 20, 60_000);
		const { client, seen } = pulling(files);
		const sink = keeping();
		const sync = new FolderSync(client, sink);
		let rounds = 0;
		for (let done = false; !done; rounds++) {
			assert.ok(rounds < 12, "it gets on at every sync");
			const before = sink.kept.size;
			const aborter = new AbortController();
			seen.cutAt = stop === "cut" ? seen.reads + 20 : Number.POSITIVE_INFINITY;
			seen.onRead = stop === "aborted" ? () => ++seen.since === 20 && aborter.abort() : undefined;
			seen.since = 0;
			done = (await sync.sync({ signal: aborter.signal })).ok;
			for (const [path, body] of sink.kept) assert.ok(body.equals(files.get(path)), path);
			assert.ok(done || sink.kept.size > before, `${stop}: ${sink.kept.size} files after ${before}`);
		}
		assert.ok(rounds > 2, `${stop}: ${rounds} syncs`);
		sameFiles(sink, files);
		assert.deepEqual([...sink.puts].filter(([, n]) => n !== 1), []);
	}
});

/** What sha256sum -z prints for `names` of `files`. */
const sumsOf = (files, names) => names.map((name) => `${createHash("sha256").update(files.get(name.slice(2))).digest("hex")}  ${name}\0`).join("");
const printed = (text, more = {}) => ({ ok: true, value: { exitCode: 0, stdout: Buffer.from(text).toString("base64"), stderr: "", timedOut: false, truncated: false, ...more } });

test("the sums decide only what need not be read again: no program, a wrong or a broken-off answer, and a file it gave none for are read as before", async () => {
	const files = project(6, 10, 60_000);
	const all = [...files.keys()];
	const wrong = (names) => names.map((name) => `${"0".repeat(64)}  ${name}\0`).join("");
	for (const [why, exec, again] of [
		["every sum is the one last put", (names) => printed(sumsOf(files, names)), []],
		["no such program", () => ({ ok: false, error: { code: "not_found", message: "sha256sum" } }), all],
		["the call throws", () => Promise.reject(new Error("the line was cut")), all],
		["it ran past its time", (names) => printed(sumsOf(files, names), { timedOut: true }), all],
		["its answer was cut", (names) => printed(sumsOf(files, names), { truncated: true }), all],
		["another exit", (names) => printed(sumsOf(files, names), { exitCode: 126 }), all],
		["words, no sums", () => printed("sha256sum: not a file\n"), all],
		["other sums", (names) => printed(wrong(names)), all],
		["the last record broken off", (names) => printed(sumsOf(files, names).slice(0, -1)), all.slice(-1)],
		["one file it could not read", (names) => printed(sumsOf(files, names.slice(1)), { exitCode: 1 }), all.slice(0, 1)],
		["names it was not asked", (names) => printed(sumsOf(files, names).replaceAll("./repo", "./other")), all],
	]) {
		const { client, seen } = pulling(files);
		const sink = keeping();
		let clock = 0;
		const sync = new FolderSync(client, sink, { now: () => clock });
		assert.equal((await sync.sync()).ok, true, why);
		seen.pulled.length = seen.alone.length = 0;
		const asked = [];
		seen.exec = ({ argv, cwd, timeoutMs }) => {
			assert.deepEqual([argv.slice(0, 3), cwd], [["sha256sum", "-z", "--"], "/workspace"]);
			assert.ok(timeoutMs > 0 && timeoutMs <= 3000, `${timeoutMs}`);
			asked.push(...argv.slice(3));
			return exec(argv.slice(3));
		};
		clock = 1000;
		assert.deepEqual(await sync.sync(), { ok: true, value: { put: 0, mkdir: 0, removed: 0, meta: false } }, why);
		assert.equal(new Set(asked).size, files.size, why);
		const read = [...seen.pulled, ...seen.alone];
		assert.equal(all.filter((path) => read.some((one) => path === one || path.startsWith(`${one}/`))).length, again.length, `${why}: ${read}`);
		assert.deepEqual([...sink.puts.values()].filter((n) => n !== 1), [], why);
		seen.pulled.length = seen.alone.length = 0;
		clock = 9000;
		assert.equal((await sync.sync()).ok, true);
		assert.deepEqual([...seen.pulled, ...seen.alone], [], `${why}: settled`);
	}
});

test("a new file is saved while the sums of saved ones are still awaited, also where the sync is stopped then", async () => {
	const files = project(6, 10, 60_000);
	const { client, seen } = pulling(files);
	const sink = keeping();
	let clock = 0;
	const sync = new FolderSync(client, sink, { now: () => clock });
	assert.equal((await sync.sync()).ok, true);
	const late = Buffer.from("written last");
	files.set("notes.md", late);
	seen.entries.push(file("notes.md", late.length));
	const stop = new AbortController();
	seen.exec = async () => {
		for (let i = 0; i < 200 && !sink.kept.has("notes.md"); i++) await new Promise((resolve) => setImmediate(resolve));
		assert.ok(sink.kept.has("notes.md"), "saved before the sums came");
		stop.abort();
		return { ok: false, error: { code: "aborted", message: "stopped" } };
	};
	clock = 1000;
	await sync.sync({ signal: stop.signal });
	sameFiles(sink, files);
	assert.deepEqual([...sink.puts.values()].filter((n) => n !== 1), []);
});

test("sums that never answer hold a sync 3 seconds, then every file due is read: one rewritten at its size in the same second is saved", async (t) => {
	const files = project(6, 10, 60_000);
	const { client, seen } = pulling(files);
	const sink = keeping();
	let clock = 0;
	const sync = new FolderSync(client, sink, { now: () => clock });
	assert.equal((await sync.sync()).ok, true);
	const path = "repo/deps/package-3/src/f4.js";
	files.set(path, Buffer.alloc(files.get(path).length, "z"));
	// The signal's own timer keeps no process alive: this one does, as a runner's line would.
	const alive = setInterval(() => {}, 1000);
	t.after(() => clearInterval(alive));
	seen.exec = (_params, { signal }) => new Promise((resolve) => signal.addEventListener("abort", () => resolve({ ok: false, error: { code: "timeout", message: "no answer" } })));
	clock = 1000;
	const began = performance.now();
	assert.equal((await sync.sync({ last: true })).ok, true);
	const took = performance.now() - began;
	assert.ok(took > 2500 && took < 10_000, `${took} ms`);
	assert.equal(sink.puts.get(path), 2);
	sameFiles(sink, files);
});

test("a file that grows after its folder was listed is put as the copy holds it, and the next sync brings it whole, though it rests by then", async () => {
	const files = new Map([["new/a.log", Buffer.from("one\n")], ["new/b.txt", Buffer.from("b\n")]]);
	const { client, seen } = pulling(files);
	const listed = seen.entries.splice(0);
	const sink = keeping();
	const sync = new FolderSync(client, sink);
	assert.deepEqual(await sync.baseline(), { ok: true, value: undefined });
	// Listed at its first size; its copy begins one write later, and one more comes while the copy is made.
	seen.entries.push(...listed);
	files.set("new/a.log", Buffer.from("one\ntwo\n"));
	assert.equal((await sync.sync()).ok, true);
	assert.equal(sink.kept.get("new/a.log").toString(), "one\ntwo\n");
	files.set("new/a.log", Buffer.from("one\ntwo\nthree\n"));
	const at = seen.entries.findIndex((entry) => entry.path.endsWith("a.log"));
	seen.entries[at] = { ...seen.entries[at], size: 14, mtimeMs: 2 };
	assert.equal((await sync.sync()).ok, true);
	sameFiles(sink, files);
	assert.deepEqual([...sink.puts], [["new/a.log", 2], ["new/b.txt", 1]]);
});

/** `client`, whose `growing` files (a set of paths) are another size at each look after the listing; `looked`: the paths looked at. */
const writing = (client, files, growing) => {
	const looked = [];
	return {
		looked,
		async call(method, params, options) {
			if (method !== "files.stat") return client.call(method, params, options);
			const path = params.path.slice("/workspace/".length);
			if (!files.has(path)) return { ok: false, error: { code: "not_found", message: path } };
			looked.push(path);
			return { ok: true, value: { type: "file", size: files.get(path).length + (growing.has(path) ? looked.length : 0), mode: 0o644, mtimeMs: 1 } };
		},
		close() {},
	};
};

test("a sync that may leave what is being written: a large file that grew since the listing keeps its saved version, its folder's others are saved, and no delete lands until a sync brings it whole", async () => {
	const mib = 1024 * 1024;
	const old = Buffer.alloc(100, "o");
	const files = new Map([["new/growing.bin", Buffer.alloc(3 * mib, "g")], ["new/still.bin", Buffer.alloc(2 * mib, "s")], ["new/note", Buffer.from("n")], ["kept.bin", Buffer.alloc(2 * mib, "k")]]);
	const growing = new Set(["new/growing.bin", "kept.bin"]);
	const { client, seen } = pulling(files);
	const at = writing(client, files, growing);
	const sink = keeping();
	const removed = [];
	const metas = [];
	sink.kept.set("kept.bin", old);
	sink.remove = async (path) => (removed.push(path), { ok: true, value: undefined });
	sink.meta = async (meta) => (metas.push(meta), { ok: true, value: undefined });
	const sync = new FolderSync(at, sink);
	sync.adopt([["kept.bin", "file"], ["gone", "file"]], { modes: { "kept.bin": 0o600 }, links: {} });
	const told = [];
	const may = { moving: (count, bytes) => told.push([count, bytes]) };
	assert.equal((await sync.sync(may)).ok, true);
	assert.deepEqual(told, [[2, 5 * mib]]);
	assert.deepEqual(at.looked.toSorted(), ["kept.bin", "new/growing.bin", "new/still.bin"], "a small file is not looked at");
	assert.deepEqual([...sink.kept.keys()].toSorted(), ["kept.bin", "new/note", "new/still.bin"]);
	assert.ok(sink.kept.get("kept.bin").equals(old), "never a part under its name");
	assert.ok(sink.kept.get("new/still.bin").equals(files.get("new/still.bin")));
	assert.deepEqual([removed, metas], [[], []]);
	assert.ok(!seen.pulled.some((path) => ["new", "new/growing.bin", "kept.bin"].includes(path)), `read: ${seen.pulled}`);
	// Written to its end: the same sync brings it.
	growing.clear();
	assert.equal((await sync.sync(may)).ok, true);
	assert.equal(told.length, 1, "none left, none told");
	sameFiles(sink, files);
	assert.deepEqual([removed, metas], [["gone"], [{ modes: {}, links: {} }]]);
});

test("a sync that may leave nothing looks at no file and reads one still being written; one that can't be looked at is read too", async () => {
	const files = new Map([["log.bin", Buffer.alloc(2 * 1024 * 1024, "l")]]);
	const { client } = pulling(files);
	const at = writing(client, files, new Set(["log.bin"]));
	const sink = keeping();
	assert.equal((await new FolderSync(at, sink).sync()).ok, true);
	assert.deepEqual(at.looked, []);
	sameFiles(sink, files);
	const other = keeping();
	const told = [];
	assert.equal((await new FolderSync(client, other).sync({ moving: (count) => told.push(count) })).ok, true);
	assert.deepEqual(told, []);
	sameFiles(other, files);
});

test("many files beside one being written are left with it, never read one by one; what is in directories beside it is saved, and the next sync brings them", async () => {
	const files = new Map([["new/growing.bin", Buffer.alloc(3 * 1024 * 1024, "g")]]);
	for (let i = 0; i < 200; i++) files.set(`new/f${i}`, Buffer.alloc(50, `${i};`)).set(`new/sub/s${i}`, Buffer.alloc(50, `s${i};`));
	const { client, seen } = pulling(files);
	const sink = keeping();
	const sync = new FolderSync(writing(client, files, new Set(["new/growing.bin"])), sink);
	// One of them stands where the saved folder has a directory, which goes before it: it is saved at once.
	sync.adopt([["new", "dir"], ["new/f7", "dir"], ["new/f7/x", "file"]]);
	const told = [];
	assert.equal((await sync.sync({ moving: (count, bytes) => told.push([count, bytes]) })).ok, true);
	assert.deepEqual(told, [[200, 3 * 1024 * 1024 + 199 * 50]]);
	assert.ok(sink.kept.get("new/f7").equals(files.get("new/f7")));
	assert.deepEqual([seen.pulled.filter((path) => path !== "new/f7"), seen.alone.filter((path) => path !== "new/f7")], [["new/sub"], []]);
	assert.equal(sink.kept.size, 201);
	assert.equal((await sync.sync()).ok, true);
	sameFiles(sink, files);
	assert.ok([...sink.puts.values()].every((n) => n === 1));
});

test("a large file being written where the saved folder has a directory, or under what it has as a file: what is saved stays until a sync brings the file", async () => {
	const files = new Map([["was-dir", Buffer.alloc(3 * 1024 * 1024, "d")], ["was-file/big", Buffer.alloc(3 * 1024 * 1024, "f")]]);
	const { client } = pulling(files);
	const sink = keeping();
	for (const path of ["was-dir/x", "was-file"]) sink.kept.set(path, Buffer.from("saved"));
	const did = [];
	sink.remove = async (path) => (did.push(path), sink.kept.delete(path), { ok: true, value: undefined });
	const sync = new FolderSync(writing(client, files, new Set(files.keys())), sink);
	sync.adopt([["was-dir", "dir"], ["was-dir/x", "file"], ["was-file", "file"]]);
	const told = [];
	assert.equal((await sync.sync({ moving: (count) => told.push(count) })).ok, true);
	assert.deepEqual([told, did, [...sink.kept.keys()].toSorted()], [[2], [], ["was-dir/x", "was-file"]]);
	assert.equal((await sync.sync()).ok, true);
	assert.deepEqual(did.toSorted(), ["was-dir", "was-dir/x", "was-file"]);
	sameFiles(sink, files);
});

test("a runner that goes after a sync left a large file being written: the saved version is whole, and the next runner's first sync of the computer brings the new one", async () => {
	const files = new Map([["log.bin", Buffer.alloc(3 * 1024 * 1024, "n")]]);
	const { client } = pulling(files);
	const sink = keeping();
	const old = Buffer.alloc(2 * 1024 * 1024, "o");
	sink.kept.set("log.bin", old);
	const at = writing(client, files, new Set(["log.bin"]));
	const first = new FolderSync(at, sink);
	first.adopt([["log.bin", "file", old.length]]);
	assert.equal((await first.sync({ moving: () => {} })).ok, true);
	assert.ok(sink.kept.get("log.bin").equals(old));
	const next = new FolderSync(at, sink);
	next.adopt([["log.bin", "file", old.length]]);
	assert.equal((await next.sync()).ok, true);
	sameFiles(sink, files);
});
