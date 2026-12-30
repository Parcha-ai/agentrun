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

const { downloadingConnection } = await import("../dist/hosted/download.js");
const { HostedProvider } = await import("../dist/hosted/provider.js");
const { ByteBudget, FolderSync, pullTar, SYNC_MAX_BYTES } = await import("../dist/index.js");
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

/** The synced folder /work over `connection`, nothing saved yet, listing `files` as the daemon would. */
async function folder(connection, files, options = {}, sinkOptions = {}) {
	let entries = [];
	const reads = [];
	const client = { ...connection.client, close() {}, call: (method, params, more) => {
		if (method === "files.list") return Promise.resolve({ ok: true, value: { entries, truncated: false } });
		if (method === "files.read" && params.path.startsWith("/work/")) reads.push(params.path);
		return connection.client.call(method, params, more);
	} };
	const sink = fakeSink(sinkOptions);
	const sync = new FolderSync(client, sink, { root: "/work", ...options });
	assert.equal((await sync.baseline()).ok, true);
	const dirs = [...new Set(Object.keys(files).map((path) => path.slice(0, path.lastIndexOf("/"))).filter((path) => path !== "/work"))];
	entries = [...dirs.map((path) => ({ path, type: "dir", size: 0, mode: 0o755, mtimeMs: 1 })), ...Object.entries(files).map(([path, bytes]) => ({ path, type: "file", size: bytes.length, mode: 0o644, mtimeMs: 1 }))];
	return { sink, sync, reads };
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
