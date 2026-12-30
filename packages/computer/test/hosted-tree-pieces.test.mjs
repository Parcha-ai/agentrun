// A tar.pull on a host with download, read from its tar in pieces (src/hosted/download.ts): a tar of any size, in order and
// whole; how many pulls read at once and what the others do; a copy that breaks off, before and after its first byte; and
// that nothing of it is left. Over the fake host, with pieces of a few kilobytes; the scripts themselves run for real in
// tree-stage.test.mjs.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fakeHost, tarOfPath } from "./fake-host.mjs";
import { fakeSink } from "./sync-folder-cases.mjs";

const { byCopies, tarsAreCopied } = await import("../dist/hosted/copied-read.js");
const { downloadingConnection } = await import("../dist/hosted/download.js");
const { HostedProvider } = await import("../dist/hosted/provider.js");
const { ByteBudget, FolderSync, pullTar, SYNC_MAX_BYTES, SYNC_MAX_ENTRIES } = await import("../dist/index.js");
const { tarOf } = await import("../dist/tar.js");

const dir = mkdtempSync(join(tmpdir(), "tree-pieces-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const DAEMON_PATH = join(dir, "computerd");
writeFileSync(DAEMON_PATH, "the daemon");
const SPEC = { image: "img", lifetimeMs: 600_000, network: "none" };

const TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 500, listedStableMs: 0, mountMs: 2_000 };
const made = (result) => {
	assert.equal(result.ok, true, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
	return result.value;
};
const PIECE = 64 * 1024;
const same = (got, tar, what) => assert.equal(Buffer.compare(Buffer.from(got), tar), 0, what);
/** Bytes no two pieces of which are alike. */
const bytesOf = (size, seed) => Buffer.from(Array.from({ length: size }, (_, i) => (i * 31 + (i >> 8) * 7 + seed) % 251));

/** A machine with `files` and a connection to it whose pulls come in pieces; `download` in place of the host's. */
async function world(t, files, { treePieces, tree = {}, download } = {}) {
	const fake = fakeHost({ download: true, ...(treePieces ? { treePieces } : {}) });
	const provider = new HostedProvider({ ...fake.host, download: undefined }, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	const ref = made(await provider.create(SPEC, { requestId: "req-1" }));
	const [m] = fake.machines.values();
	for (const [path, bytes] of Object.entries(files)) m.files.set(path, bytes);
	const notes = [];
	const plain = made(await provider.connect(ref));
	const own = fake.host.download.bind(fake.host);
	const connection = downloadingConnection(fake.host, download ? (...args) => download(own, ...args) : own, ref.id, plain, { execMs: 2_000, downloadMs: 2_000 }, (words) => notes.push(words), { pieceBytes: PIECE, placeMs: 200, pieceMs: 2_000, ...tree });
	t.after(() => connection.close());
	const begun = fake.requests.length;
	const pull = (path) => pullTar(connection.client, path);
	return { fake, m, connection, notes, pull, slow: () => fake.requests.slice(begun).filter((r) => r.method === "tar.pull.read").length };
}
/** The pieces left in m, once their removal (which holds up no read) has had a moment. */
async function left(m) {
	const found = () => [...m.files.keys()].filter((path) => path.startsWith("/run/agentrun-read/"));
	for (let i = 0; i < 200 && found().length > 0; i++) await new Promise((done) => setTimeout(done, 5));
	return found();
}

test("a folder and one file of many pieces come whole and in order from one tar each, none of it through the bridge", async (t) => {
	const { fake, m, pull, slow, notes } = await world(t, { "/work/tree/a.bin": bytesOf(5 * PIECE + 3, 1), "/work/tree/sub/b.bin": bytesOf(2 * PIECE, 2), "/work/tree/c.txt": Buffer.from("c\n") });
	for (const path of ["/work/tree", "/work/tree/a.bin"]) {
		const before = fake.downloads.length;
		same(made(await pull(path)), tarOfPath(m, path), path);
		const pieces = fake.downloads.slice(before);
		assert.equal(pieces.length, Math.ceil(tarOfPath(m, path).length / PIECE), "each piece once");
		assert.ok(pieces.every(({ maxBytes }) => maxBytes === PIECE), "held to a piece's bound");
	}
	assert.equal(fake.trees.length, 2);
	assert.equal(slow(), 0);
	assert.deepEqual(notes, []);
	assert.deepEqual(await left(m), []);
});

test("a tar that ends with a piece's last byte is whole, with no piece after it", async (t) => {
	const { fake, m, pull, slow } = await world(t, { "/work/a.bin": bytesOf(PIECE, 3) }, { tree: { pieceBytes: 512 } });
	const tar = tarOfPath(m, "/work/a.bin");
	assert.equal(tar.length % 512, 0);
	same(made(await pull("/work/a.bin")), tar);
	assert.equal(fake.downloads.length, tar.length / 512);
	assert.equal(slow(), 0);
	assert.deepEqual(await left(m), []);
});

test("a piece not there yet is asked for again; one that does not come in time leaves the pull the daemon's", async (t) => {
	const files = { "/work/a.bin": bytesOf(3 * PIECE, 4) };
	const late = await world(t, files, { treePieces: { waits: 2 } });
	same(made(await late.pull("/work/a.bin")), tarOfPath(late.m, "/work/a.bin"));
	assert.equal(late.slow(), 0);
	const never = await world(t, files, { treePieces: { waits: Infinity }, tree: { pieceMs: 50 } });
	same(made(await never.pull("/work/a.bin")), tarOfPath(never.m, "/work/a.bin"));
	assert.ok(never.slow() > 0);
	assert.match(never.notes[0], /: the copy took too long$/);
	assert.deepEqual(await left(never.m), []);
});

test("ten files pulled at once all come from their copies, two at a time", async (t) => {
	let now = 0;
	let most = 0;
	const reading = new Set();
	const files = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`/work/${i}.bin`, bytesOf(3 * PIECE + i, i)]));
	const { fake, m, connection, slow, notes } = await world(t, files, {
		// Slower than the longest wait for a place in all: a pull waits while the others are read.
		tree: { placeMs: 120 },
		download: async (own, id, path, ...rest) => {
			const dir = path.slice(0, path.lastIndexOf("/"));
			reading.add(dir);
			now = [...reading].filter((each) => !fake.trees.find((tree) => tree.dir === each)?.gone).length;
			most = Math.max(most, now);
			await new Promise((done) => setTimeout(done, 30));
			return own(id, path, ...rest);
		},
	});
	// The daemon has a pull open at a connection's eight at most.
	const paths = Object.keys(files);
	const got = {};
	await Promise.all(Array.from({ length: 8 }, async () => {
		for (let path = paths.shift(); path !== undefined; path = paths.shift()) got[path] = made(await pullTar(connection.client, path));
	}));
	for (const path of Object.keys(files)) same(got[path], tarOfPath(m, path), path);
	assert.equal(slow(), 0);
	assert.deepEqual(notes, []);
	assert.ok(most <= 3, `${most} at once`);
	assert.equal(fake.trees.length, 10);
	assert.deepEqual(await left(m), []);
});

test("a pull whose place does not come free while no copy is read is the daemon's, so two readers never wait for each other; an ended pull gives its place on", async (t) => {
	const files = Object.fromEntries(["a", "b", "c", "d"].map((name, i) => [`/work/${name}.bin`, bytesOf(2 * PIECE, i)]));
	const { fake, m, connection, pull, slow, notes } = await world(t, files);
	const paused = [];
	for (const path of ["/work/a.bin", "/work/b.bin"]) {
		const { id } = made(await connection.client.call("tar.pull.begin", { path }));
		assert.equal(made(await connection.client.call("tar.pull.read", { id, maxBytes: 100 })).eof, false);
		paused.push(id);
	}
	same(made(await pull("/work/c.bin")), tarOfPath(m, "/work/c.bin"));
	assert.ok(slow() > 0);
	assert.match(notes[0], /: no other pull's copy moved, so it did not wait longer for its turn$/);
	assert.equal(fake.trees.length, 2);
	made(await connection.client.call("tar.pull.end", { id: paused[0] }));
	const before = slow();
	same(made(await pull("/work/d.bin")), tarOfPath(m, "/work/d.bin"));
	assert.equal(slow(), before);
	made(await connection.client.call("tar.pull.end", { id: paused[1] }));
	assert.deepEqual(await left(m), []);
});

test("a copy that breaks off after its first byte fails the pull, and says so at each read after; nothing of it is left", async (t) => {
	const files = { "/work/a.bin": bytesOf(5 * PIECE, 5) };
	const short = (k) => async (own, id, path, ...rest) => { const got = await own(id, path, ...rest); return path.endsWith(`/${k}`) ? got.subarray(0, -512) : got; };
	for (const [what, options, words] of [
		["tar ended badly", { treePieces: { failsAt: 3 } }, /^a pull's downloaded copy ended part way: it changed while it was copied$/],
		["a piece came short", { download: short(2) }, /^a pull's downloaded copy ended part way: a piece of its copy came short$/],
	]) {
		const { m, connection, notes, slow } = await world(t, files, options);
		const { id } = made(await connection.client.call("tar.pull.begin", { path: "/work/a.bin" }));
		let answered = 0;
		let read;
		do {
			read = await connection.client.call("tar.pull.read", { id, maxBytes: 10_000 });
			if (read.ok) answered += Buffer.from(read.value.data, "base64").length;
		} while (read.ok && !read.value.eof);
		assert.equal(read.error?.code, "invalid", what);
		assert.ok(answered > 0 && answered < tarOfPath(m, "/work/a.bin").length, `${what}: ${answered}`);
		assert.equal((await connection.client.call("tar.pull.read", { id })).error?.code, "invalid", what);
		assert.equal(slow(), 0, `${what}: never another tar's bytes behind these`);
		assert.match(notes[0], words);
		made(await connection.client.call("tar.pull.end", { id }).then((ended) => (ended.ok ? ended : { ok: true })));
		assert.deepEqual(await left(m), [], what);
	}
});

test("a pull ended or its connection closed part way, between two pieces or while one is made or downloaded, takes its pieces from the machine and says nothing", async (t) => {
	for (const how of ["end", "close"])
		for (const when of ["between", "made", "downloaded"]) {
			let arrived;
			const there = new Promise((resolve) => (arrived = resolve));
			let go;
			const held = new Promise((resolve) => (go = resolve));
			const { fake, m, connection, notes } = await world(t, { "/work/a.bin": bytesOf(5 * PIECE, 6) }, {
				...(when === "made" ? { treePieces: { waits: Infinity } } : {}),
				...(when === "downloaded" ? { download: async (own, id, path, ...rest) => { arrived(); await held; return own(id, path, ...rest); } } : {}),
			});
			const { id } = made(await connection.client.call("tar.pull.begin", { path: "/work/a.bin" }));
			const read = connection.client.call("tar.pull.read", { id, maxBytes: 100 });
			if (when === "between") made(await read);
			else if (when === "downloaded") await there;
			else while (!(fake.trees[0]?.asked.length > 3)) await new Promise((done) => setTimeout(done, 1));
			if (how === "end") await connection.client.call("tar.pull.end", { id });
			else await connection.close();
			go();
			await read;
			assert.deepEqual(await left(m), [], `${how}, ${when}`);
			assert.equal(fake.trees[0].gone, true, `${how}, ${when}`);
			const asked = fake.trees[0].asked.length;
			await new Promise((done) => setTimeout(done, 20));
			assert.ok(fake.trees[0].asked.length <= asked + 1, `${how}, ${when}: no one asks for a piece any more`);
			assert.deepEqual(notes, [], `${how}, ${when}`);
		}
});

/** The synced folder /work over `connection`, listing what `list` was last given (path: bytes, less those `hidden`) as the daemon would, first
 *  `files`: nothing saved yet. `copied`: whether its listings are noted as a downloading connection's are; `shut`: the
 *  directories its user can't read, each listed with nothing in it. */
async function folder(connection, files, { copied = true, more = [], shut = [], stat, ...options } = {}, sinkOptions = {}) {
	let entries = [];
	const reads = [];
	const asked = [];
	const client = { ...connection.client, close() {}, call: (method, params, rest) => {
		if (method === "files.list") {
			const answer = shut.includes(params.path) ? { ok: false, error: { code: "denied", message: `${params.path}: permission denied` } } : { ok: true, value: { entries, truncated: false } };
			return Promise.resolve(copied ? byCopies(answer) : answer);
		}
		if (method === "files.stat" && params.path.includes("/.not-there-")) return Promise.resolve({ ok: false, error: { code: "not_found", message: "no such file or directory" } });
		if (method === "files.stat" && shut.includes(params.path)) return Promise.resolve({ ok: true, value: { type: "dir", size: 0, mode: 0o700, mtimeMs: 1 } });
		if (method === "files.stat" && stat) return Promise.resolve({ ok: true, value: stat(params.path) });
		if (method === "files.read" && params.path.startsWith("/work/")) reads.push(params.path);
		if (method === "tar.pull.begin") asked.push(params.path);
		return connection.client.call(method, params, rest);
	} };
	const sink = fakeSink(sinkOptions);
	const sync = new FolderSync(client, sink, { root: "/work", ...options });
	assert.equal((await sync.baseline()).ok, true);
	const list = (now, mtimeOf = () => 1, hidden = []) => {
		const dirs = new Set();
		for (const path of Object.keys(now)) for (let at = path.slice(0, path.lastIndexOf("/")); at !== "/work"; at = at.slice(0, at.lastIndexOf("/"))) dirs.add(at);
		entries = [...[...dirs].sort().map((path) => ({ path, type: "dir", size: 0, mode: 0o755, mtimeMs: 1 })), ...Object.entries(now).map(([path, bytes]) => ({ path, type: "file", size: bytes.length, mode: 0o644, mtimeMs: mtimeOf(path) })), ...more].filter(({ path }) => !hidden.includes(path));
	};
	list(files);
	const puts = () => sink.calls.filter(([call]) => call === "put").map(([, path]) => path);
	return { sink, sync, reads, asked, list, puts };
}
/** Many small files in one directory, some four pieces of tar. */
const many = () => Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`/work/d/f${String(i).padStart(3, "0")}.txt`, Buffer.alloc(512, 65 + (i % 26))]));

test("a copy that breaks off part way is made anew for what it did not bring, twice at most, and no file is put twice; after that each is read on its own", async (t) => {
	const cut = () => {
		let done = false;
		return async (own, id, path, ...rest) => {
			if (!path.endsWith("/3") || done) return own(id, path, ...rest);
			done = true;
			throw new Error("socket hang up");
		};
	};
	for (const [what, options, tars, single] of [
		["a file shrank", { treePieces: (n) => (n === 1 ? { failsAt: 3 } : "ok") }, 2, false],
		["twice", { treePieces: (n) => (n < 3 ? { failsAt: n + 1 } : "ok") }, 3, false],
		["the connection of a download was cut", { download: cut() }, 2, false],
		["each time", { treePieces: { failsAt: 2 } }, 3, true],
	]) {
		const files = many();
		const { fake, m, connection, slow } = await world(t, files, options);
		const { sink, sync, reads } = await folder(connection, files);
		assert.deepEqual(await sync.sync().then(({ ok, error }) => [ok, error?.message]), [true, undefined], what);
		const puts = sink.calls.filter(([call]) => call === "put").map(([, path]) => path);
		assert.deepEqual([...puts].sort(), Object.keys(files).map((path) => path.slice("/work/".length)).sort(), `${what}: each file once`);
		assert.equal(fake.trees.filter(({ path }) => path === "/work/d").length, tars, what);
		assert.equal(reads.length > 0, single, `${what}: ${reads.length} read on their own`);
		assert.equal(slow(), 0, what);
		assert.deepEqual(await left(m), [], what);
	}
});

test("a piece whose call lost its answer is asked for again, twice at most, and the tar goes on from it; a tar whose first call lost it is begun anew, twice at most, before the daemon's line is taken", async (t) => {
	const lostCall = async () => { throw new Error("socket hang up"); };
	// A vendor whose stream of the command broke: its exit was never read.
	const lostExit = async (proc) => {
		await proc.wait();
		return { ...proc, wait: async () => -1 };
	};
	for (const lost of [lostCall, lostExit]) for (const [what, lose, tars, line = false] of [
		["one call", (k, n) => k === 3 && n === 1, 1],
		["two in a row", (k, n) => k === 3 && n <= 2, 1],
		["three in a row", (k, n) => k === 3 && n <= 3, 2],
		["the call that starts the tar", (k, n) => k === 1 && n === 1, 2],
		["that call twice", (k, n) => k === 1 && n <= 2, 3],
		["that call each time", (k) => k === 1, 3, true],
	]) {
		const files = many();
		const { fake, m, connection, notes, slow } = await world(t, files);
		const exec = fake.host.exec.bind(fake.host);
		const asked = new Map();
		fake.host.exec = async (id, argv, ctx) => {
			const kind = /# agentrun-computer: (tree-pieces|tree-next)/.exec(argv.join("\n"))?.[1];
			if (kind === undefined) return exec(id, argv, ctx);
			const k = kind === "tree-pieces" ? 1 : Number(argv.at(-1));
			asked.set(k, (asked.get(k) ?? 0) + 1);
			const proc = await exec(id, argv, ctx);
			return lose(k, asked.get(k)) ? lost(proc) : proc;
		};
		const { sync, puts, reads } = await folder(connection, files);
		assert.equal((await sync.sync()).ok, true, what);
		assert.deepEqual(puts().sort(), names(files), what);
		assert.equal(fake.trees.length, tars, what);
		assert.deepEqual([reads, slow() > 0, notes.length], [[], line, line || what === "three in a row" ? 1 : 0], `${what}: ${notes}`);
		assert.deepEqual(await left(m), [], what);
	}
});

test("a first piece that is still being made is asked for again where the call that looks for it lost its answer: the tar is not begun anew", async (t) => {
	for (const lost of [1, 2, 3]) {
		const files = many();
		const { fake, m, connection, slow } = await world(t, files, { treePieces: { waits: 1 } });
		const exec = fake.host.exec.bind(fake.host);
		let looked = 0;
		fake.host.exec = async (id, argv, ctx) => {
			const kind = /# agentrun-computer: (tree-pieces|tree-next)/.exec(argv.join("\n"))?.[1];
			const proc = await exec(id, argv, ctx);
			if (kind === "tree-next" && Number(argv.at(-1)) === 1 && ++looked <= lost) throw new Error("socket hang up");
			return proc;
		};
		const { sync, puts, reads } = await folder(connection, files);
		assert.equal((await sync.sync()).ok, true, `${lost}`);
		assert.deepEqual(puts().sort(), names(files), `${lost}`);
		assert.deepEqual([fake.trees.length, reads, slow() > 0], [1, [], lost === 3], `${lost}`);
		assert.deepEqual(await left(m), [], `${lost}`);
	}
});

test("a sync stopped in the pause before a piece is asked for again asks for nothing more and leaves no piece", async (t) => {
	for (const k of [1, 3]) {
		const files = many();
		const { fake, m, connection } = await world(t, files);
		const exec = fake.host.exec.bind(fake.host);
		const stop = new AbortController();
		let after = 0;
		fake.host.exec = async (id, argv, ctx) => {
			const kind = /# agentrun-computer: (tree-pieces|tree-next)/.exec(argv.join("\n"))?.[1];
			if (kind === undefined) return exec(id, argv, ctx);
			if (stop.signal.aborted) after++;
			const proc = await exec(id, argv, ctx);
			if (k !== (kind === "tree-pieces" ? 1 : Number(argv.at(-1)))) return proc;
			setTimeout(() => stop.abort(), 20);
			throw new Error("socket hang up");
		};
		const { sync } = await folder(connection, files);
		assert.equal((await sync.sync({ signal: stop.signal })).ok, false);
		await new Promise((done) => setTimeout(done, 700));
		assert.equal(after, 0, `piece ${k}`);
		assert.deepEqual(await left(m), [], `piece ${k}`);
	}
});

test("a copy anew counts each file's bytes once against what a sync reads", async (t) => {
	const files = many();
	const { connection } = await world(t, files, { treePieces: (n) => (n < 3 ? { failsAt: n + 1 } : "ok") });
	const { sync } = await folder(connection, files);
	const synced = await sync.sync();
	assert.equal(synced.ok, true);
	assert.equal(synced.value.bytes ?? 200 * 512, 200 * 512);
});

test("two folders and many larger files that would take the whole memory budget all come from their copies: none waits for its place with its memory taken", async (t) => {
	const MB = 1024 * 1024;
	const files = { ...many(), ...Object.fromEntries(Object.entries(many()).map(([path, bytes]) => [path.replace("/d/", "/e/"), bytes])) };
	for (let i = 0; i < 10; i++) files[`/work/large${i}.bin`] = bytesOf(MB + i, i);
	const { connection, slow, notes, m } = await world(t, files, { tree: { placeMs: 5_000 }, download: async (own, ...args) => { await new Promise((done) => setTimeout(done, 10)); return own(...args); } });
	const { sink, sync } = await folder(connection, files, { budget: new ByteBudget(6 * MB) });
	const at = Date.now();
	assert.equal((await sync.sync()).ok, true);
	assert.ok(Date.now() - at < 4_000, `${Date.now() - at} ms: nobody waited a place's time out`);
	assert.equal(sink.calls.filter(([call]) => call === "put").length, 410);
	assert.equal(slow(), 0);
	assert.deepEqual(notes, []);
	assert.deepEqual(await left(m), []);
});

/** Directories `from` to `to` under /work/tree, three below each, two files in each of those. */
const spread = (from, to) => Object.fromEntries(Array.from({ length: to - from }, (_, n) => n + from).flatMap((n) => Array.from({ length: 6 }, (_, i) => [`/work/tree/p${String(n).padStart(3, "0")}/lib${i % 3}/f${i}.txt`, Buffer.from(`${n} ${i}\n`)])));
const names = (files) => Object.keys(files).map((path) => path.slice("/work/".length)).sort();

test("a folder of many small directories comes as one tar where tars are downloaded, its parent new or saved already; each file is put once", async (t) => {
	const first = spread(0, 60);
	const all = spread(0, 300);
	const { fake, m, connection, slow } = await world(t, all);
	// Its parent new, and past the size from which the daemon's own tars are cut at their directories.
	const big = { ...first, ...Object.fromEntries(Array.from({ length: 40 }, (_, n) => [`/work/tree/b${n}/one.bin`, bytesOf(300_000, n)])) };
	for (const [path, bytes] of Object.entries(big)) m.files.set(path, bytes);
	const { sync, puts, list, asked, reads } = await folder(connection, big);
	assert.equal((await sync.sync()).ok, true);
	assert.deepEqual(asked, ["/work/tree"]);
	assert.deepEqual(puts().sort(), names(big));
	// Then 240 more directories beside those saved.
	for (const path of Object.keys(big)) if (path.startsWith("/work/tree/b")) m.files.delete(path);
	list(all);
	const before = puts().length;
	assert.equal((await sync.sync()).ok, true);
	assert.deepEqual(asked, ["/work/tree", "/work/tree"]);
	assert.deepEqual(puts().slice(before).sort(), names(spread(60, 300)), "the saved ones came along and are put no second time");
	assert.deepEqual(reads, []);
	assert.equal(fake.trees.length, 2);
	assert.equal(slow(), 0);
	assert.deepEqual(await left(m), []);
});

test("where tars are not downloaded, new directories beside saved ones are a tar each, and a large folder is cut, as ever", async (t) => {
	const all = spread(0, 40);
	const { connection } = await world(t, all);
	const { sync, list, asked, puts } = await folder(connection, spread(0, 20), { copied: false });
	assert.equal((await sync.sync()).ok, true);
	list(all);
	assert.equal((await sync.sync()).ok, true);
	assert.equal(asked.length, 1 + 20);
	assert.deepEqual(puts().sort(), names(all));
});

test("a file that ends every tar it is in costs its own directory alone: the rest comes by the directories beside it, each file put once", async (t) => {
	const all = spread(0, 40);
	const bad = "/work/tree/p020";
	// Each tar with that directory in it ends at its third piece, or at its first where it is that directory's own.
	const { connection, m } = await world(t, all, { treePieces: (_, path) => (path === "/work/tree" ? { failsAt: 3 } : path.startsWith(bad) ? { failsAt: 1 } : "ok"), tree: { pieceBytes: 16 * 1024 } });
	const { sync, asked, reads, puts } = await folder(connection, all);
	assert.equal((await sync.sync()).ok, true);
	assert.deepEqual(puts().sort(), names(all));
	assert.equal(asked.filter((path) => path === "/work/tree").length, 3);
	assert.ok(asked.length <= 3 + 40, `${asked.length} tars`);
	assert.ok(reads.length <= 12, `${reads.length} of 240 files read on their own`);
	assert.deepEqual(await left(m), []);
});

test("a few changed files in a large saved folder are read on their own, and a new directory beside a large saved file is not read with it", async (t) => {
	const saved = { ...spread(0, 200), "/work/tree/saved.bin": Buffer.alloc(9_000_000, 5) };
	const { connection, m } = await world(t, saved);
	const { sync, asked, reads, puts, list } = await folder(connection, saved);
	assert.equal((await sync.sync()).ok, true);
	// Files as new as the newest are read a second time by the first sync a second later: here, before what is counted.
	await new Promise((done) => setTimeout(done, 1_100));
	assert.equal((await sync.sync()).ok, true);
	asked.length = 0;
	reads.length = 0;
	const changed = Object.keys(spread(7, 8)).slice(0, 3);
	for (const path of changed) m.files.set(path, Buffer.from("other\n"));
	list({ ...saved, ...Object.fromEntries(changed.map((path) => [path, Buffer.from("other\n")])) }, (path) => (changed.includes(path) ? 5_000 : 1));
	let before = puts().length;
	assert.equal((await sync.sync()).ok, true);
	assert.deepEqual([asked, [...reads].sort()], [[], changed]);
	assert.deepEqual(puts().slice(before).sort(), changed.map((path) => path.slice("/work/".length)));
	const more = spread(200, 202);
	for (const [path, bytes] of Object.entries(more)) m.files.set(path, bytes);
	list({ ...saved, ...more }, (path) => (changed.includes(path) ? 5_000 : 1));
	before = puts().length;
	assert.equal((await sync.sync()).ok, true);
	assert.ok(!asked.includes("/work/tree"), "the saved bytes would come along");
	assert.deepEqual(puts().slice(before).sort(), names(more));
});

/** `count` files spread evenly over 60 directories of /work/tree, as a program that fills them all in turn leaves them. */
const evenly = (from, to, size = 300) => Object.fromEntries(Array.from({ length: to - from }, (_, n) => n + from).map((n) => [`/work/tree/p${String(n % 60).padStart(2, "0")}/lib${n % 3}/f${String(n).padStart(4, "0")}.bin`, Buffer.alloc(size, n % 251)]));

test("a folder saved while it was filled, more than half of every directory of it, comes whole by one tar: nothing singly, nothing put twice, only what is saved counted as read", async (t) => {
	const all = evenly(0, 1500);
	const { fake, connection, m, slow } = await world(t, all);
	const { sync, asked, reads, puts, list } = await folder(connection, evenly(0, 930));
	assert.equal((await sync.sync()).ok, true);
	asked.length = 0;
	list(all);
	const before = puts().length;
	const taken = [];
	assert.equal((await sync.sync({ taken: (bytes) => taken.push(bytes) })).ok, true);
	assert.deepEqual([asked, reads], [["/work/tree"], []]);
	assert.deepEqual(puts().slice(before).sort(), names(evenly(930, 1500)));
	assert.equal(taken.at(-1), 570 * 300, "what the tar brought beside them is given back");
	assert.equal(slow(), 0);
	assert.equal(fake.trees.length, 2);
	assert.deepEqual(await left(m), []);
});

test("the last of a folder saved while it was filled, one file in thirteen of every directory, comes by one tar too", async (t) => {
	const all = evenly(0, 1570, 12_700);
	const { connection, m, slow } = await world(t, all, { tree: { pieceBytes: 8 * 1024 * 1024 } });
	const { sync, asked, reads, puts, list } = await folder(connection, evenly(0, 1449, 12_700));
	assert.equal((await sync.sync()).ok, true);
	// What was saved has had its second look (a file as new as its listing), so only what is new is read.
	await new Promise((done) => setTimeout(done, 1_100));
	assert.equal((await sync.sync()).ok, true);
	asked.length = 0;
	reads.length = 0;
	list(all);
	const before = puts().length;
	assert.equal((await sync.sync()).ok, true);
	assert.deepEqual([asked, reads], [["/work/tree"], []]);
	assert.deepEqual(puts().slice(before).sort(), names(evenly(1449, 1570)));
	assert.equal(slow(), 0);
	assert.deepEqual(await left(m), []);
});

test("where no copy of such a folder can be made, its new files alone are read, and the daemon's own tar of it is not", async (t) => {
	for (const how of ["fail", { failsAt: 2 }]) {
		const all = evenly(0, 1500);
		let broken = false;
		const { connection, m, slow } = await world(t, all, { treePieces: () => (broken ? how : "ok"), tree: { pieceBytes: 256 * 1024 } });
		const { sync, asked, reads, puts, list } = await folder(connection, evenly(0, 930));
		assert.equal((await sync.sync()).ok, true);
		asked.length = 0;
		broken = true;
		list(all);
		const before = puts().length;
		const slowBefore = slow();
		assert.equal((await sync.sync()).ok, true);
		assert.deepEqual(puts().slice(before).sort(), names(evenly(930, 1500)), JSON.stringify(how));
		assert.deepEqual([...new Set(asked)], ["/work/tree"], JSON.stringify(how));
		assert.ok(reads.length > 0 && reads.every((path) => path in evenly(930, 1500)), JSON.stringify(how));
		// The daemon answers a pull's first read before its tar is known to be no copy.
		assert.ok(slow() - slowBefore <= 1, `${slow() - slowBefore} reads of the daemon's tar`);
		assert.deepEqual(await left(m), [], JSON.stringify(how));
	}
});

test("an archive of such a folder that would pass what a sync reads by a file nobody wants of it fails no save: its new files are read on their own", async (t) => {
	const all = evenly(0, 1500);
	let grown = false;
	// A saved file of it, by the archive's word as large as all a sync may read.
	const download = async (own, ...rest) => (grown ? lying("p00/lib0/f0000.bin", SYNC_MAX_BYTES + 1) : own(...rest));
	const { connection, m, slow } = await world(t, all, { download, tree: { pieceBytes: 8 * 1024 * 1024 } });
	const { sync, asked, reads, puts, list } = await folder(connection, evenly(0, 930));
	assert.equal((await sync.sync()).ok, true);
	asked.length = 0;
	grown = true;
	list(all);
	const before = puts().length;
	const taken = [];
	const synced = await sync.sync({ taken: (bytes) => taken.push(bytes) });
	assert.deepEqual([synced.ok, synced.error?.message], [true, undefined]);
	assert.deepEqual([asked, [...reads].sort()], [["/work/tree"], Object.keys(evenly(930, 1500)).sort()]);
	assert.deepEqual(puts().slice(before).sort(), names(evenly(930, 1500)));
	assert.equal(taken.at(-1), 570 * 300);
	assert.equal(slow(), 0);
	assert.deepEqual(await left(m), []);
});

test("a log written while such a folder's tar is made costs nothing where it grows; where it shrinks the tar is made twice more, then what is missing is read on its own, and each file is put once", async (t) => {
	const log = "/work/tree/build.log";
	for (const how of ["grows", "shrinks"]) {
		const first = { ...evenly(0, 930), [log]: bytesOf(100_000, 5) };
		const all = { ...evenly(0, 1500), [log]: bytesOf(200_000, 5) };
		let broken = false;
		const { connection, m, slow } = await world(t, all, { treePieces: () => (broken ? { failsAt: 3 } : "ok"), tree: { pieceBytes: 256 * 1024 } });
		const { sync, asked, reads, puts, list } = await folder(connection, first);
		assert.equal((await sync.sync()).ok, true);
		asked.length = 0;
		reads.length = 0;
		broken = how === "shrinks";
		// Longer by now than its listing says.
		m.files.set(log, bytesOf(210_000, 5));
		list(all, (path) => (path === log ? 2 : 1));
		const before = puts().length;
		assert.equal((await sync.sync()).ok, true, how);
		assert.deepEqual(puts().slice(before).sort(), names({ ...evenly(930, 1500), [log]: 1 }), how);
		assert.deepEqual(asked, Array(how === "grows" ? 1 : 3).fill("/work/tree"), how);
		if (how === "grows") assert.deepEqual(reads, []);
		else assert.ok(reads.length > 0 && reads.length < 570, `${reads.length} read on their own`);
		assert.equal(slow(), 0, how);
		assert.deepEqual(await left(m), [], how);
	}
});

test("where the new files are all in one of two folders, that one is the tar, and the other, saved, does not come along", async (t) => {
	const saved = { "/work/tree/other/big.bin": Buffer.alloc(6_000_000, 7) };
	const inOne = (from, to) => Object.fromEntries(Object.entries(evenly(from, to)).map(([path, bytes]) => [path.replace("/work/tree/", "/work/tree/one/"), bytes]));
	const all = { ...saved, ...inOne(0, 600) };
	const { connection } = await world(t, all);
	const { sync, asked, reads, puts, list } = await folder(connection, { ...saved, ...inOne(0, 400) });
	assert.equal((await sync.sync()).ok, true);
	asked.length = 0;
	list(all);
	const before = puts().length;
	assert.equal((await sync.sync()).ok, true);
	assert.deepEqual([asked, reads], [["/work/tree/one"], []]);
	assert.deepEqual(puts().slice(before).sort(), names(inOne(400, 600)));
});

test("a hundred small files changed in a large saved folder are read on their own", async (t) => {
	const saved = { ...evenly(0, 1500), "/work/tree/saved.bin": Buffer.alloc(80_000_000, 7) };
	const { connection, m } = await world(t, saved);
	const { sync, asked, reads, puts, list } = await folder(connection, saved);
	assert.equal((await sync.sync()).ok, true);
	await new Promise((done) => setTimeout(done, 1_100));
	assert.equal((await sync.sync()).ok, true);
	asked.length = 0;
	reads.length = 0;
	const changed = Object.fromEntries(Object.keys(evenly(0, 100)).map((path) => [path, Buffer.from("other\n")]));
	for (const [path, bytes] of Object.entries(changed)) m.files.set(path, bytes);
	list({ ...saved, ...changed }, (path) => (path in changed ? 5_000 : 1));
	const before = puts().length;
	assert.equal((await sync.sync()).ok, true);
	assert.deepEqual([asked, [...reads].sort()], [[], Object.keys(changed).sort()]);
	assert.deepEqual(puts().slice(before).sort(), names(changed));
});

test("a folder over the most entries is never read whole, and what is left out of it is not put", async (t) => {
	const files = Object.fromEntries(Array.from({ length: SYNC_MAX_ENTRIES + 50 }, (_, n) => [`/work/tree/d${String(n % 100).padStart(2, "0")}/f${String(n).padStart(5, "0")}`, Buffer.from("x")]));
	const { connection } = await world(t, files, { tree: { pieceBytes: 4 * 1024 * 1024 } });
	const { sync, asked, puts } = await folder(connection, files);
	await sync.sync({ moving: () => undefined });
	assert.ok(!asked.includes("/work/tree"));
	assert.ok(puts().length <= SYNC_MAX_ENTRIES);
	assert.equal(new Set(puts()).size, puts().length);
});

test("a folder that can't be read rules out every downloaded tar above it, saved before or not, and one beside it still comes whole", async (t) => {
	const all = spread(0, 40);
	const hidden = "/work/tree/p020/private";
	const { connection } = await world(t, all);
	const { sync, asked, reads, puts } = await folder(connection, all, { shut: [hidden], more: [{ path: hidden, type: "dir", size: 0, mode: 0o700, mtimeMs: 1 }] });
	assert.deepEqual((await sync.sync()).error.unsaved.unkept, { named: [{ path: "tree/p020/private", dir: true, reason: "unreadable" }], count: 1, entries: 1 });
	assert.deepEqual(asked.filter((path) => path === "/work/tree" || path === "/work/tree/p020" || path === hidden), []);
	assert.ok(asked.length >= 39);
	assert.deepEqual(puts().sort(), names(all));
	assert.ok(reads.length <= 6, `${reads.length} files read on their own`);
});

test("a folder whose saved files can't be read any more rules out every downloaded tar above it, and what was saved of it stays", async (t) => {
	const first = { ...spread(0, 1), "/work/tree/private/kept.txt": Buffer.from("kept") };
	const all = { ...spread(0, 40), "/work/tree/private/kept.txt": Buffer.from("kept") };
	const { connection } = await world(t, all);
	const shut = [];
	const { sync, sink, asked, puts, list } = await folder(connection, first, { shut });
	assert.equal((await sync.sync()).ok, true);
	const before = puts().length;
	asked.length = 0;
	shut.push("/work/tree/private");
	list({ ...spread(0, 40), "/work/tree/private/x": Buffer.from("") }, () => 1, ["/work/tree/private/x"]);
	const told = await sync.sync();
	assert.equal(told.error?.code, "refused");
	assert.deepEqual(told.error.unsaved.unkept.named, [{ path: "tree/private", dir: true, reason: "unreadable" }]);
	assert.ok(!asked.includes("/work/tree"));
	assert.deepEqual(puts().slice(before).sort(), names(spread(1, 40)));
	assert.deepEqual(sink.calls.filter(([call]) => call === "remove"), []);
});

test("a folder that can't be read in one saved while it was filled: no tar above it, and all the rest is saved", async (t) => {
	const all = evenly(0, 1500);
	const { connection } = await world(t, all);
	const shut = [];
	const more = [];
	const { sync, sink, asked, puts, list } = await folder(connection, evenly(0, 930), { shut, more });
	assert.equal((await sync.sync()).ok, true);
	const before = puts().length;
	asked.length = 0;
	const hidden = `${Object.keys(all)[0].slice(0, Object.keys(all)[0].lastIndexOf("/"))}/private`;
	shut.push(hidden);
	more.push({ path: hidden, type: "dir", size: 0, mode: 0o700, mtimeMs: 1 });
	list(all);
	assert.deepEqual((await sync.sync()).error.unsaved.unkept.named, [{ path: hidden.slice("/work/".length), dir: true, reason: "unreadable" }]);
	assert.deepEqual(asked.filter((path) => `${hidden}/`.startsWith(`${path}/`)), []);
	assert.deepEqual(puts().slice(before).sort(), names(evenly(930, 1500)));
	assert.deepEqual(sink.calls.filter(([call]) => call === "remove"), []);
});

test("a name that can't be stored rules out no downloaded tar above it: the folder comes as one, without that file", async (t) => {
	const all = spread(0, 40);
	const { connection, m } = await world(t, all);
	m.files.set("/work/tree/p020/a\\b", Buffer.from("no"));
	const { sync, asked, reads, puts } = await folder(connection, all, { more: [{ path: "/work/tree/p020/a\\b", type: "file", size: 2, mode: 0o644, mtimeMs: 1 }] });
	const told = await sync.sync();
	assert.equal(told.error?.code, "refused");
	assert.deepEqual(told.error.unsaved.unkept.named, [{ path: "tree/p020/a\\b", dir: false, reason: "name" }]);
	assert.deepEqual([asked, reads], [["/work/tree"], []]);
	assert.deepEqual(puts().sort(), names(all));
});

test("a log being written beside many new directories does not keep them from coming as one tar, and is not saved out of it", async (t) => {
	const first = spread(0, 60);
	const all = { ...spread(0, 700), "/work/tree/notes.bin": bytesOf(3_000_000, 8), "/work/tree/build.log": bytesOf(1_500_000, 4) };
	const { m, connection } = await world(t, all);
	m.files.set("/work/tree/build.log", bytesOf(1_600_000, 4));
	const stat = (path) => ({ path, type: "file", size: m.files.get(path).length, mode: 0o644, mtimeMs: path.endsWith(".log") ? 9 : 1 });
	const { sync, asked, reads, puts, list } = await folder(connection, first, { stat });
	assert.equal((await sync.sync()).ok, true);
	const before = puts().length;
	asked.length = 0;
	list(all);
	const moving = [];
	assert.equal((await sync.sync({ moving: (...told) => moving.push(told) })).ok, true);
	assert.deepEqual([asked, reads], [["/work/tree"], []]);
	const { "/work/tree/build.log": _, ...rest } = all;
	assert.deepEqual(puts().slice(before).sort(), names(rest).filter((path) => !names(first).includes(path)));
	assert.deepEqual(moving, [[1, 1_500_000]]);
});

test("where all of a folder would pass what a sync reads, every file that fits is saved, and none of it by a tar with the one left out", async (t) => {
	const all = spread(0, 40);
	const { connection } = await world(t, all);
	const huge = { path: "/work/tree/huge.bin", type: "file", size: SYNC_MAX_BYTES, mode: 0o644, mtimeMs: 1 };
	const { sync, asked, reads, puts } = await folder(connection, all, { more: [huge] });
	await sync.sync();
	assert.ok(!asked.includes("/work/tree"));
	assert.ok(!reads.includes(huge.path));
	assert.deepEqual(puts().sort(), names(all));
});

test("a file saved from a tar that broke and deleted before the next one is no matter: every file still there is saved once", async (t) => {
	const all = spread(0, 200);
	// One read of a tar is eight of these pieces: the first is through before the twelfth breaks off.
	let saved = [];
	let made_;
	let held;
	const download = async (own, id, path, ...rest) => {
		if (saved.length > 0 || !path.endsWith("/12")) return own(id, path, ...rest);
		while (held.puts().length < 6) await new Promise((done) => setTimeout(done, 2));
		saved = held.puts();
		for (const path of saved) made_.m.files.delete(`/work/${path}`);
		throw new Error("socket hang up");
	};
	made_ = await world(t, all, { download, tree: { pieceBytes: 64 * 1024 } });
	held = await folder(made_.connection, all);
	assert.equal((await held.sync.sync()).ok, true);
	assert.ok(saved.length >= 6);
	assert.deepEqual(held.asked, ["/work/tree", "/work/tree"]);
	assert.deepEqual(held.puts().sort(), names(all));
});

test("a provider's connection says of its listings whether its tars are downloaded, and one without download that they are not", async (t) => {
	for (const download of [true, false]) {
		const fake = fakeHost({ download });
		const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
		const connection = made(await provider.connect(made(await provider.create(SPEC, { requestId: "req-1" }))));
		t.after(() => connection.close());
		assert.equal(tarsAreCopied(await connection.client.call("files.list", { path: "/work", depth: 1 })), download);
	}
});

/** A header of `name` that says `size` bytes follow it, and none of them. */
function lying(name, size) {
	const header = tarOf([{ name, type: "file", mode: 0o644, body: Buffer.alloc(0) }]).subarray(0, 512);
	header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "latin1");
	header.fill(" ", 148, 156);
	header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `, 148, "latin1");
	return header;
}

test("a piece another was put in the place of saves nothing but files the folder's listing has, within its bytes; a tar that then does not add up saves none past there", async (t) => {
	const names = Array.from({ length: 200 }, (_, i) => `d/f${String(i).padStart(3, "0")}.txt`);
	const files = Object.fromEntries(names.map((name, i) => [`/work/${name}`, Buffer.alloc(512, 65 + (i % 26))]));
	const forged = (entries) => {
		const body = Buffer.concat(entries.map((entry) => (Buffer.isBuffer(entry) ? entry : tarOf([entry]).subarray(0, 1024))));
		return Buffer.concat([body, bytesOf(PIECE - body.length, 9)]);
	};
	const small = (name, extra = {}) => ({ name, type: "file", mode: 0o644, body: Buffer.alloc(512, 33), ...extra });
	for (const [what, piece, code] of [
		["names out of the folder, one not listed, a link in a file's place, then no tar at all", forged([small("../../outside.txt"), small("/etc/cron.d/x"), small("unlisted.txt"), small("a/../../b.txt")]), "aborted"],
		["a listed file said to be larger than a sync reads", forged([lying("f190.txt", SYNC_MAX_BYTES + 1)]), "limit"],
	]) {
		const { m, connection, slow } = await world(t, files, { download: async (own, id, path, ...rest) => { const got = await own(id, path, ...rest); return path.endsWith("/2") ? piece : got; } });
		const { sink, sync } = await folder(connection, files);
		const synced = await sync.sync();
		assert.equal(synced.ok, false, what);
		assert.equal(synced.error.code, code, `${what}: ${synced.error.message}`);
		const puts = sink.calls.filter(([call]) => call === "put");
		assert.ok(puts.length > 0 && puts.length < 200, `${what}: ${puts.length} files from before it`);
		for (const [, path, body] of puts) {
			assert.ok(names.includes(path), `${what}: ${path}`);
			assert.equal(body, `${files[`/work/${path}`].length} bytes`);
		}
		assert.deepEqual(sink.calls.filter(([call]) => call === "remove"), [], what);
		assert.equal(slow(), 0);
		assert.deepEqual(await left(m), []);
	}
});
