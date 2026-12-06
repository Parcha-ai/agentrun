// What a synced folder's sync holds in memory: bounded by bytes across every sync of the process (ByteBudget), never by
// files. Several syncs of large files at once, against a scripted computer that makes each file's bytes as they are
// read, hold at most the budget (plus the chunk each open pull has read and not yet handed on), and land every file
// byte for byte; a sink that takes pieces gets each large file in pieces, one that takes none gets it whole.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { ByteBudget, FolderSync, SYNC_BUDGET_BYTES, SYNC_WINDOW_BYTES, syncBudget } from "../dist/index.js";
import { MAX_CHUNK_BYTES } from "../dist/protocol.js";

const MiB = 1024 * 1024;

/** File `seed`'s bytes from `offset`, `length` of them: a pattern no two seeds share, made as it is asked for. */
const PATTERN = 1_048_573;
const patterns = new Map();
function bytesOf(seed, offset, length) {
	if (!patterns.has(seed)) {
		const block = Buffer.alloc(PATTERN * 2);
		for (let i = 0; i < PATTERN; i++) block[i] = (i * 131 + seed * 977 + (i >> 9)) & 0xff;
		block.copy(block, PATTERN, 0, PATTERN);
		patterns.set(seed, block);
	}
	const block = patterns.get(seed);
	const out = Buffer.allocUnsafe(length);
	for (let at = 0; at < length; ) {
		const from = (offset + at) % PATTERN;
		const n = Math.min(length - at, PATTERN);
		block.copy(out, at, from, from + n);
		at += n;
	}
	return out;
}
const sha256Of = (seed, size) => {
	const hash = createHash("sha256");
	for (let at = 0; at < size; at += 8 * MiB) hash.update(bytesOf(seed, at, Math.min(8 * MiB, size - at)));
	return hash.digest("hex");
};

/** A ustar header of a file or directory `name` of `size` bytes. */
function ustar(name, size, type = "0") {
	const block = Buffer.alloc(512);
	const octal = (value, width) => `${value.toString(8).padStart(width - 1, "0")}\0`;
	block.write(name, 0, 100);
	block.write(octal(type === "5" ? 0o755 : 0o644, 8), 100);
	block.write(octal(0, 8), 108);
	block.write(octal(0, 8), 116);
	block.write(octal(size, 12), 124);
	block.write(octal(1, 12), 136);
	block.write("        ", 148);
	block.write(type, 156);
	block.write("ustar\0", 257);
	block.write("00", 263);
	let sum = 0;
	for (const byte of block) sum += byte;
	block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
	return block;
}

/**
 * A computer whose /workspace holds `files` (path to { size, seed }) once `state.changed`, nothing before: files.list,
 * files.stat, files.read and tar.pull of a file or a directory, each file's bytes made as a tar.pull.read reaches them.
 * `meter.read` counts the file bytes handed out.
 */
function computer(files, state, meter) {
	const entries = () => {
		if (!state.changed) return [];
		const dirs = new Set();
		for (const path of Object.keys(files)) for (let at = path.indexOf("/"); at > 0; at = path.indexOf("/", at + 1)) dirs.add(path.slice(0, at));
		return [
			...[...dirs].map((dir) => ({ path: `/workspace/${dir}`, type: "dir", size: 0, mode: 0o755, mtimeMs: 1 })),
			...Object.entries(files).map(([path, { size }]) => ({ path: `/workspace/${path}`, type: "file", size, mode: 0o644, mtimeMs: state.mtimeMs ?? 1 })),
		];
	};
	const pulls = new Map();
	let ids = 0;
	/** The pieces of a tar of `paths` (relative to `base`): each header, then each body made as it is read, then the end. */
	function* tarOf(base, paths) {
		for (const path of paths) {
			const { size, seed } = files[path];
			const name = base === "" ? path.slice(path.lastIndexOf("/") + 1) : path.slice(base.length + 1);
			yield { bytes: ustar(name, size) };
			for (let at = 0; at < size; at += MAX_CHUNK_BYTES) yield { seed: seed + (state.reseed ?? 0), at, length: Math.min(MAX_CHUNK_BYTES, size - at) };
			if (size % 512 !== 0) yield { bytes: Buffer.alloc(512 - (size % 512)) };
		}
		yield { bytes: Buffer.alloc(1024) };
	}
	return {
		async call(method, params) {
			const under = params.path?.slice("/workspace/".length);
			if (method === "files.list") return { ok: true, value: { entries: params.path === "/workspace" ? entries() : entries().filter((entry) => entry.path.startsWith(`${params.path}/`)), truncated: false } };
			if (method === "files.stat") return { ok: true, value: { type: "file", size: 1, mode: 0o644, mtimeMs: 1 } };
			if (method === "files.read") {
				const { size, seed } = files[under];
				meter.read(size);
				return { ok: true, value: { data: bytesOf(seed + (state.reseed ?? 0), 0, size).toString("base64"), size, eof: true } };
			}
			if (method === "tar.pull.begin") {
				const paths = files[under] !== undefined ? [under] : Object.keys(files).filter((path) => path.startsWith(`${under}/`)).sort();
				const id = `pull-${++ids}`;
				pulls.set(id, tarOf(files[under] !== undefined ? "" : under, paths));
				return { ok: true, value: { id } };
			}
			if (method === "tar.pull.read") {
				if (state.breakPull !== undefined && meter.out >= state.breakPull) {
					state.breakPull = undefined;
					return { ok: false, error: { code: "unreachable", message: "the computer went away" } };
				}
				const step = pulls.get(params.id).next();
				if (step.done) return { ok: true, value: { data: "", eof: true } };
				const piece = step.value;
				if (piece.bytes !== undefined) return { ok: true, value: { data: piece.bytes.toString("base64"), eof: false } };
				meter.read(piece.length);
				return { ok: true, value: { data: bytesOf(piece.seed, piece.at, piece.length).toString("base64"), eof: false } };
			}
			if (method === "tar.pull.end") {
				pulls.delete(params.id);
				return { ok: true, value: {} };
			}
			return { ok: false, error: { code: "unsupported", message: method } };
		},
		close() {},
	};
}

/**
 * A sink that lands what it is given: a whole body at once, and pieces a part of 8 MiB at a time (as a disk's multipart
 * upload holds them), so what it holds counts as held until the part is written. `meter.landed` counts the bytes
 * written; each file's hash is kept.
 */
function sink(meter, { pieces = true } = {}) {
	const ok = { ok: true, value: undefined };
	const landed = {};
	const calls = [];
	const base = {
		landed,
		calls,
		async put(path, body) {
			calls.push(["put", path, body.length]);
			landed[path] = createHash("sha256").update(body).digest("hex");
			meter.landed += body.length;
			return ok;
		},
		async mkdir() {
			return ok;
		},
		async remove() {
			return ok;
		},
		async meta() {
			return ok;
		},
	};
	if (!pieces) return base;
	return {
		...base,
		/** Paths whose next putStream fails part way, its bytes read up to then. */
		failing: new Set(),
		async putStream(path, size, chunks) {
			calls.push(["putStream", path, size]);
			if (this.failing.delete(path)) {
				let read = 0;
				for await (const chunk of chunks) {
					read += chunk.length;
					meter.landed += chunk.length;
					if (read > 9 * MiB) return { ok: false, error: { code: "unreachable", message: "the disk went away" } };
				}
			}
			const hash = createHash("sha256");
			let part = 0;
			for await (const chunk of chunks) {
				hash.update(chunk);
				part += chunk.length;
				if (part >= 8 * MiB) {
					meter.landed += part;
					part = 0;
				}
				await new Promise((resolve) => setImmediate(resolve));
			}
			meter.landed += part;
			landed[path] = hash.digest("hex");
			return ok;
		},
	};
}

/** Bytes handed out by the computer (`out`) and landed by the sink (`landed`); `peak`: the most handed out and not yet
 *  landed at once, which is what the syncs held. */
function meterOf() {
	const meter = {
		out: 0,
		landed: 0,
		peak: 0,
		read(bytes) {
			meter.out += bytes;
			meter.peak = Math.max(meter.peak, meter.out - meter.landed);
		},
	};
	return meter;
}

const FOLDER = {
	"a.bin": { size: 24 * MiB + 3, seed: 1 },
	"b.bin": { size: 24 * MiB + 517, seed: 2 },
	"c.bin": { size: 20 * MiB, seed: 3 },
	"t/d.bin": { size: 18 * MiB + 1, seed: 4 },
	"t/e.bin": { size: 6 * MiB + 9, seed: 5 },
	"t/small.txt": { size: 1000, seed: 6 },
	"s.txt": { size: 300, seed: 7 },
};

test("ByteBudget: grants in the order asked, a large one never passed over; one past the capacity runs alone; an abort while waiting holds nothing", async () => {
	assert.equal(SYNC_BUDGET_BYTES, 256 * MiB);
	assert.equal(syncBudget.capacity, SYNC_BUDGET_BYTES);
	assert.ok(SYNC_WINDOW_BYTES >= 2 * 5 * MiB, "a window holds two parts of the least size a multipart upload takes");
	const budget = new ByteBudget(100);
	const order = [];
	const a = await budget.acquire(60);
	const big = budget.acquire(80).then((release) => (order.push("big"), release));
	const small = budget.acquire(10).then((release) => (order.push("small"), release));
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(order, [], "10 fits beside 60, but 80 asked first");
	a();
	const releaseBig = await big;
	const releaseSmall = await small;
	assert.deepEqual(order, ["big", "small"]);
	assert.equal(budget.held, 90);
	releaseBig();
	releaseBig();
	assert.equal(budget.held, 10, "a second release does nothing");
	releaseSmall();
	const whole = await budget.acquire(1_000);
	assert.equal(budget.held, 100, "cut to the capacity");
	const controller = new AbortController();
	const waiting = budget.acquire(1, controller.signal);
	const behind = budget.acquire(1);
	controller.abort(new Error("stop"));
	await assert.rejects(waiting, /stop/);
	whole();
	(await behind)();
	assert.equal(budget.held, 0);
	assert.equal(budget.peak, 100);
	await assert.rejects(budget.acquire(1, AbortSignal.abort(new Error("gone"))), /gone/);
	assert.throws(() => new ByteBudget(0), RangeError);
});

test("two syncs of large files at once hold at most their shared budget, not the files, and land each byte for byte", async () => {
	const budget = new ByteBudget(32 * MiB);
	const meter = meterOf();
	const runs = [0, 100].map((offset) => {
		const files = Object.fromEntries(Object.entries(FOLDER).map(([path, file]) => [path, { ...file, seed: file.seed + offset }]));
		const state = { changed: false };
		const into = sink(meter);
		return { files, state, into, sync: new FolderSync(computer(files, state, meter), into, { budget }) };
	});
	for (const run of runs) assert.deepEqual(await run.sync.baseline(), { ok: true, value: undefined });
	for (const run of runs) run.state.changed = true;
	const result = await Promise.all(runs.map((run) => run.sync.sync()));
	for (const synced of result) assert.deepEqual(synced, { ok: true, value: { put: 7, mkdir: 0, removed: 0, meta: false } });
	for (const run of runs) {
		assert.deepEqual(run.into.landed, Object.fromEntries(Object.entries(run.files).map(([path, { size, seed }]) => [path, sha256Of(seed, size)])), "every file byte for byte");
		// Past the window in pieces, the rest whole: a file in a new tree as much as one on its own.
		assert.deepEqual(run.into.calls.map(([how, path]) => [how, path]).sort(), [
			["put", "s.txt"],
			["put", "t/e.bin"],
			["put", "t/small.txt"],
			["putStream", "a.bin"],
			["putStream", "b.bin"],
			["putStream", "c.bin"],
			["putStream", "t/d.bin"],
		]);
	}
	assert.equal(meter.out, meter.landed, "everything read landed");
	assert.ok(budget.peak <= budget.capacity, `granted ${budget.peak}`);
	assert.equal(budget.held, 0, "every grant let go");
	// What an open pull has read and not handed on is one chunk: 8 pulls a sync.
	const slack = 2 * 8 * MAX_CHUNK_BYTES;
	assert.ok(meter.peak <= budget.capacity + slack, `held ${(meter.peak / MiB).toFixed(1)} MiB at once, more than the ${budget.capacity / MiB} MiB budget`);
});

test("a sink that takes no pieces is handed each file whole, under a grant of its size cut to the budget, so it runs alone", async () => {
	const budget = new ByteBudget(16 * MiB);
	const meter = meterOf();
	const files = { "a.bin": { size: 24 * MiB, seed: 11 }, "b.bin": { size: 20 * MiB, seed: 12 }, "c.txt": { size: 10, seed: 13 } };
	const state = { changed: false };
	const into = sink(meter, { pieces: false });
	const folder = new FolderSync(computer(files, state, meter), into, { budget });
	await folder.baseline();
	state.changed = true;
	const result = await folder.sync();
	assert.deepEqual(result, { ok: true, value: { put: 3, mkdir: 0, removed: 0, meta: false } });
	assert.deepEqual(into.landed, Object.fromEntries(Object.entries(files).map(([path, { size, seed }]) => [path, sha256Of(seed, size)])));
	assert.ok(meter.peak <= 24 * MiB + 8 * MAX_CHUNK_BYTES, `held ${(meter.peak / MiB).toFixed(1)} MiB: one large file at a time`);
});

test("a large file read again unchanged (the racy rule's re-read, a touch) puts nothing; one rewritten at the same size is put again", async () => {
	const meter = meterOf();
	const files = { "a.bin": { size: 20 * MiB, seed: 21 } };
	const state = { changed: false };
	const into = sink(meter);
	let clock = 0;
	const folder = new FolderSync(computer(files, state, meter), into, { budget: new ByteBudget(32 * MiB), now: () => clock });
	await folder.baseline();
	state.changed = true;
	assert.deepEqual(await folder.sync(), { ok: true, value: { put: 1, mkdir: 0, removed: 0, meta: false } });
	clock = 10_000;
	state.mtimeMs = 2;
	assert.deepEqual(await folder.sync(), { ok: true, value: { put: 0, mkdir: 0, removed: 0, meta: false } }, "a touch: the same bytes");
	state.mtimeMs = 3;
	state.reseed = 1;
	assert.deepEqual(await folder.sync(), { ok: true, value: { put: 1, mkdir: 0, removed: 0, meta: false } }, "new bytes of the same size");
	assert.equal(into.landed["a.bin"], sha256Of(22, 20 * MiB));
	assert.deepEqual(into.calls, [
		["putStream", "a.bin", 20 * MiB],
		["putStream", "a.bin", 20 * MiB],
	]);
});

test("a large file whose put failed, or whose pull broke part way, lands at the next sync, byte for byte, and the sync before says so in words", async () => {
	const meter = meterOf();
	const files = { "a.bin": { size: 20 * MiB, seed: 31 }, "b.bin": { size: 18 * MiB, seed: 32 } };
	const state = { changed: false };
	const into = sink(meter);
	const budget = new ByteBudget(32 * MiB);
	const folder = new FolderSync(computer(files, state, meter), into, { budget });
	await folder.baseline();
	state.changed = true;
	into.failing.add("a.bin");
	const failed = await folder.sync();
	assert.equal(failed.ok, false);
	assert.equal(failed.error.code, "unreachable");
	assert.match(failed.error.message, /^1 of the folder's changes did not land, and are sent again at the next sync: a\.bin: the disk went away$/);
	assert.equal(into.landed["a.bin"], undefined);
	assert.equal(budget.held, 0, "every grant let go");
	assert.deepEqual(await folder.sync(), { ok: true, value: { put: 1, mkdir: 0, removed: 0, meta: false } }, "sent again");
	assert.equal(into.landed["a.bin"], sha256Of(31, 20 * MiB));
	assert.equal(into.landed["b.bin"], sha256Of(32, 18 * MiB));

	files["c.bin"] = { size: 30 * MiB, seed: 33 };
	state.breakPull = meter.out + 12 * MiB;
	const broke = await folder.sync();
	assert.equal(broke.ok, false);
	assert.equal(broke.error.code, "unreachable");
	assert.match(broke.error.message, /c\.bin: the computer went away/);
	assert.equal(into.landed["c.bin"], undefined, "nothing of a broken pull lands");
	assert.equal(budget.held, 0);
	assert.deepEqual(await folder.sync(), { ok: true, value: { put: 1, mkdir: 0, removed: 0, meta: false } });
	assert.equal(into.landed["c.bin"], sha256Of(33, 30 * MiB));
});
