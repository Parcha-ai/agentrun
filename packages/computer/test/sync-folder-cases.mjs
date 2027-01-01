// The synced folder's delta (src/sync-folder.ts) against a real computerd: each change made in the folder by a shell
// in the computer (a write, a move, rm -rf, chmod, a symlink, a same-ms same-size rewrite, one in a push's own tick, a
// new tree) lands on a fake sink exactly once, through the reads it should take (files.read up to 512 KiB, a tar.pull
// above it and for a new tree); a file past SYNC_WINDOW_BYTES reaches a sink that takes pieces in pieces, byte for byte. Run on a computerd on this host in a user namespace (sync-folder.test.mjs), and in a
// Docker computer (docker/sync-folder.docker.test.mjs).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { FolderSync } from "../dist/index.js";
import { MAX_CHUNK_BYTES } from "../dist/protocol.js";

const RACY_MS = 1000;

/** A sink that records each call, in order, a body as its text, or its length past 64 bytes. With `pieces`, it also
 *  takes a file in pieces (putStream), recorded with its length and hash, and `largestPiece` is the largest it was given. */
export function fakeSink({ pieces = false } = {}) {
	const calls = [];
	const done = { ok: true, value: undefined };
	const sink = {
		calls,
		largestPiece: 0,
		async put(path, body) {
			calls.push(["put", path, body.length > 64 ? `${body.length} bytes` : Buffer.from(body).toString()]);
			return done;
		},
		async mkdir(path) {
			calls.push(["mkdir", path]);
			return done;
		},
		async remove(path, type) {
			calls.push(["remove", path, type]);
			return done;
		},
		async meta(meta) {
			calls.push(["meta", meta]);
			return done;
		},
	};
	if (pieces) {
		sink.putStream = async (path, size, chunks) => {
			const hash = createHash("sha256");
			let length = 0;
			for await (const chunk of chunks) {
				sink.largestPiece = Math.max(sink.largestPiece, chunk.length);
				hash.update(chunk);
				length += chunk.length;
			}
			assert.equal(length, size, path);
			calls.push(["putStream", path, `${length} bytes`, hash.digest("hex")]);
			return done;
		};
	}
	return sink;
}

/** The sha256 of what `seq 1 n` prints. */
const seqHash = (n) => {
	const hash = createHash("sha256");
	for (let from = 1; from <= n; from += 100_000) {
		const lines = [];
		for (let i = from; i < Math.min(from + 100_000, n + 1); i++) lines.push(i);
		hash.update(`${lines.join("\n")}\n`);
	}
	return hash.digest("hex");
};

/** The client with each read of bytes it is asked for recorded, by its path under root. */
function counting(client, root, reads) {
	const under = (path) => path.slice(root.length + 1);
	return {
		call(method, params, options) {
			if (method === "files.read") reads.push(["files.read", under(params.path)]);
			if (method === "tar.pull.begin") reads.push(["tar.pull", under(params.path)]);
			return client.call(method, params, options);
		},
		close() {},
	};
}

const byPath = (a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1);
const sorted = (calls) => [...calls].sort(byPath);

/**
 * The cases, each in a folder of its own under base: { name, setup, run(folder) }. setup is the shell that makes the
 * folder's state before baseline(); run makes the change and holds what the sink and the reads show.
 */
export const CASES = [
	{
		name: "a write: a changed file and a new one by files.read, a large one by tar.pull, each put once; a re-read of the same bytes puts nothing",
		setup: "printf 'a\\n' > a.txt && head -c 614400 /dev/zero > big.bin && printf 'old\\n' > old.txt",
		async run(folder) {
			await folder.sh("printf 'aa\\n' > a.txt && printf 'new\\n' > b.txt && head -c 614401 /dev/zero > big.bin");
			assert.deepEqual(await folder.sync(10_000), { put: 3, mkdir: 0, removed: 0, meta: false });
			assert.deepEqual(sorted(folder.sink.calls), [
				["put", "a.txt", "aa\n"],
				["put", "b.txt", "new\n"],
				["put", "big.bin", "614401 bytes"],
			]);
			assert.deepEqual(sorted(folder.reads), [
				["files.read", "a.txt"],
				["files.read", "b.txt"],
				["tar.pull", "big.bin"],
			]);
			assert.deepEqual(await folder.sync(10_000), { put: 0, mkdir: 0, removed: 0, meta: false }, "nothing changed");
			assert.deepEqual(await folder.sync(10_000 + RACY_MS), { put: 0, mkdir: 0, removed: 0, meta: false }, "the racy re-read finds the same bytes");
			assert.equal(folder.sink.calls.length, 3, "each change landed once");
			const after = folder.reads.length;
			await folder.sync(20_000);
			assert.equal(folder.reads.length, after, "settled: nothing read again");
		},
	},
	{
		name: "many files written at once: their racy re-read is one tar of their directory, and a same-size rewrite in the same second among them is put; one changed file, or files beside a very large one, are read each on its own",
		setup: "mkdir -p t/a t/b w && head -c 16777217 /dev/zero > w/large.bin && printf 'k\n' > t/keep && touch -d '2026-01-02 03:04:05' w/large.bin t/keep",
		async run(folder) {
			await folder.sh("for d in t/a t/b w; do for i in 1 2 3 4 5 6; do echo $i > $d/f$i; done; done; touch -d '2026-01-02 03:04:05' t/a/* t/b/* w/f*");
			const read = (dir) => [1, 2, 3, 4, 5, 6].map((i) => ["files.read", `${dir}/f${i}`]);
			assert.deepEqual(await folder.sync(10_000), { put: 18, mkdir: 0, removed: 0, meta: false });
			assert.deepEqual(sorted(folder.reads), sorted([...read("w"), ["tar.pull", "t"]]), "t as one tar, what it holds already passed over");
			folder.reads.length = 0;
			await folder.sh("echo 9 > t/b/f3 && touch -d '2026-01-02 03:04:05' t/b/f3");
			assert.deepEqual(await folder.sync(10_000 + RACY_MS), { put: 1, mkdir: 0, removed: 0, meta: false }, "every one of them is read again, and the one rewritten is put");
			assert.deepEqual(folder.sink.calls.at(-1), ["put", "t/b/f3", "9\n"]);
			assert.deepEqual(sorted(folder.reads), sorted([...read("w"), ["tar.pull", "t"]]));
			folder.reads.length = 0;
			assert.deepEqual(await folder.sync(20_000), { put: 0, mkdir: 0, removed: 0, meta: false });
			assert.deepEqual(folder.reads, [], "settled: nothing read again");
			await folder.sh("echo changed > t/a/f1");
			assert.deepEqual(await folder.sync(30_000), { put: 1, mkdir: 0, removed: 0, meta: false });
			assert.deepEqual(folder.reads, [["files.read", "t/a/f1"]]);
		},
	},
	{
		name: "a file its user can't read in a directory read as one tar: it alone fails, and those beside it land",
		setup: "mkdir d",
		async run(folder) {
			await folder.sh("for i in 1 2 3 4 5 6; do echo $i > d/f$i; done; chmod 000 d/f1");
			// Root reads it all the same.
			const root = await folder.sh("test ! -r d/f1").then(() => false, () => true);
			const synced = await folder.asked(10_000);
			if (root) return assert.equal(synced.ok, true);
			assert.equal(synced.ok, false);
			assert.equal(synced.error.code, "denied");
			assert.match(synced.error.message, /^1 of the folder's changes did not land, and are sent again at the next sync: d\/f1: /);
			assert.deepEqual(folder.sink.calls.map(([, path]) => path).sort(), ["d/f2", "d/f3", "d/f4", "d/f5", "d/f6"]);
			assert.ok(folder.reads.some(([method, path]) => method === "tar.pull" && path === "d"));
		},
	},
	{
		name: "a folder its user may list and not enter: nothing of it is deleted, and it is named; entered again, the sync is whole",
		setup: "mkdir -p d/in && printf 'a\\n' > d/a && printf 'b\\n' > d/in/b",
		async run(folder) {
			await folder.sh("chmod 644 d");
			// Root enters it all the same.
			const root = await folder.sh("test ! -x d").then(() => false, () => true);
			const synced = await folder.asked(10_000);
			if (!synced.ok) assert.deepEqual([synced.error.code, synced.error.unsaved.unkept], ["refused", { named: [{ path: "d", dir: true, reason: "unreadable" }], count: 1, entries: 1 }]);
			else assert.ok(root);
			assert.deepEqual(folder.sink.calls.filter(([call]) => call === "remove"), []);
			await folder.sh("chmod 755 d && rm d/a");
			assert.equal((await folder.asked(20_000)).ok, true);
			assert.deepEqual(folder.sink.calls.filter(([call]) => call === "remove"), [["remove", "d/a", "file"]]);
		},
	},
	{
		name: "a folder moved so deep that its path is longer than the system takes: it is left out and named, and the rest is saved, what is above it too",
		// Two halves of a path no program can name in one.
		setup: "n=$(printf %0200d 0) && p=$n/$n/$n/$n/$n/$n/$n/$n/$n/$n/$n && mkdir -p a/$p b/$p && printf a > a/$p/f && printf b > b/$p/f",
		async run(folder) {
			const p = Array(11).fill("0".repeat(200)).join("/");
			await folder.sh("n=$(printf %0200d 0) && mv b a/$n/$n/$n/$n/$n/$n/$n/$n/$n/$n/$n/b && printf n > new");
			const synced = await folder.asked(10_000);
			await folder.sh("n=$(printf %0200d 0) && mv a/$n/$n/$n/$n/$n/$n/$n/$n/$n/$n/$n/b b");
			assert.equal(synced.error?.code, "refused", JSON.stringify(synced).slice(0, 500));
			const [{ path, dir, reason }, ...others] = synced.error.unsaved.unkept.named;
			assert.deepEqual([others, dir, reason, path.startsWith(`a/${p}/b/0`)], [[], true, "too_long", true]);
			assert.deepEqual(folder.sink.calls.filter(([method]) => method === "put"), [["put", "new", "n"]]);
			assert.deepEqual(folder.sink.calls.filter(([method]) => method === "remove"), []);
			// Back where it was: what was saved of it there is as it was, and only the folders made for it are deleted.
			assert.deepEqual(await folder.sync(20_000), { put: 0, mkdir: 0, removed: 10, meta: false });
			assert.deepEqual(folder.sink.calls.filter(([method, path]) => method === "remove" && !path.startsWith(`a/${p}/b`)), []);
		},
	},
	{
		name: "the synced folder itself, its user may list it and not enter: the sync fails and deletes nothing; entered again, it is whole; emptied, its files are deleted",
		setup: "mkdir d && printf 'a\\n' > d/a",
		async run(folder) {
			const enters = await folder.chmod("644");
			const shut = await folder.asked(10_000);
			// Root enters it all the same.
			if (enters) assert.equal(shut.ok, true);
			else assert.deepEqual([shut.error.code, shut.error.unsaved], ["denied", undefined]);
			assert.deepEqual(folder.sink.calls.filter(([call]) => call !== "meta"), []);
			await folder.chmod("755");
			assert.equal((await folder.asked(20_000)).ok, true);
			assert.deepEqual(folder.sink.calls.filter(([call]) => call !== "meta"), []);
			await folder.sh("rm -r d");
			assert.equal((await folder.asked(30_000)).ok, true);
			assert.deepEqual(folder.sink.calls.filter(([call]) => call === "remove").map(([, path]) => path), ["d/a", "d"]);
		},
	},
	{
		name: "a move: the file put at its new path before it is removed from its old, each once",
		setup: "printf 'a\\n' > a.txt && mkdir keep && printf 'k\\n' > keep/k",
		async run(folder) {
			await folder.sh("mkdir b && mv a.txt b/a.txt && mv keep/k keep/k2");
			assert.deepEqual(await folder.sync(10_000), { put: 2, mkdir: 0, removed: 2, meta: false });
			assert.deepEqual(sorted(folder.sink.calls), [
				["put", "b/a.txt", "a\n"],
				["put", "keep/k2", "k\n"],
				["remove", "a.txt", "file"],
				["remove", "keep/k", "file"],
			]);
			const at = (op, path) => folder.sink.calls.findIndex((call) => call[0] === op && call[1] === path);
			assert.ok(at("put", "b/a.txt") < at("remove", "a.txt") && at("put", "keep/k2") < at("remove", "keep/k"), JSON.stringify(folder.sink.calls));
			assert.deepEqual(sorted(folder.reads), [
				["files.read", "keep/k2"],
				["tar.pull", "b"],
			]);
			assert.deepEqual(await folder.sync(10_000), { put: 0, mkdir: 0, removed: 0, meta: false });
		},
	},
	{
		name: "rm -rf: every file under it removed once, then every directory, deepest first, nothing read",
		setup: "mkdir -p d/e/f && printf x > d/x && printf y > d/e/y && printf t > t",
		async run(folder) {
			await folder.sh("rm -rf d");
			assert.deepEqual(await folder.sync(10_000), { put: 0, mkdir: 0, removed: 5, meta: false });
			assert.deepEqual(folder.sink.calls, [
				["remove", "d/e/y", "file"],
				["remove", "d/x", "file"],
				["remove", "d/e/f", "dir"],
				["remove", "d/e", "dir"],
				["remove", "d", "dir"],
			]);
			assert.deepEqual(folder.reads, []);
			assert.deepEqual(await folder.sync(10_000), { put: 0, mkdir: 0, removed: 0, meta: false });
		},
	},
	{
		name: "chmod: the folder's modes written once, no bytes read; back to the default, written once more",
		setup: "printf x > a.sh && mkdir bin",
		async run(folder) {
			await folder.sh("chmod 0755 a.sh && chmod 0700 bin");
			assert.deepEqual(await folder.sync(10_000), { put: 0, mkdir: 0, removed: 0, meta: true });
			assert.deepEqual(folder.sink.calls, [["meta", { modes: { "a.sh": 0o755, bin: 0o700 }, links: {} }]]);
			assert.deepEqual(folder.reads, []);
			assert.deepEqual(await folder.sync(10_000), { put: 0, mkdir: 0, removed: 0, meta: false });
			await folder.sh("chmod 0644 a.sh && chmod 0755 bin");
			assert.deepEqual(await folder.sync(10_000), { put: 0, mkdir: 0, removed: 0, meta: true });
			assert.deepEqual(folder.sink.calls[1], ["meta", { modes: {}, links: {} }]);
		},
	},
	{
		name: "a folder left with a link alone: the file that went is deleted, at a sync and at the last, and the folder stays",
		setup: "mkdir -p d e && chmod 700 e && printf a > d/a && printf b > e/b && ln -s x d/l && ln -s x e/l",
		async run(folder) {
			await folder.sh("rm d/a");
			assert.equal((await folder.asked(10_000)).ok, true);
			await folder.sh("rm e/b");
			assert.equal((await folder.asked(20_000, { last: true })).ok, true);
			assert.deepEqual(folder.sink.calls.filter(([call]) => call === "remove" || call === "mkdir"), [["mkdir", "d"], ["remove", "d/a", "file"], ["mkdir", "e"], ["remove", "e/b", "file"]]);
		},
	},
	{
		name: "a symlink: its target, as written, in the folder's links once, never followed; removed, gone from them",
		setup: "printf a > a.txt",
		async run(folder) {
			await folder.sh("ln -s a.txt l && ln -s ../outside up");
			assert.deepEqual(await folder.sync(10_000), { put: 0, mkdir: 0, removed: 0, meta: true });
			assert.deepEqual(folder.sink.calls, [["meta", { modes: {}, links: { l: "a.txt", up: "../outside" } }]]);
			assert.deepEqual(folder.reads, []);
			await folder.sh("rm l");
			assert.deepEqual(await folder.sync(10_000), { put: 0, mkdir: 0, removed: 0, meta: true });
			assert.deepEqual(folder.sink.calls, [
				["meta", { modes: {}, links: { l: "a.txt", up: "../outside" } }],
				["meta", { modes: {}, links: { up: "../outside" } }],
			]);
		},
	},
	{
		name: "many bytes due their second read are summed in the computer: nothing is read again but the one rewritten at its size in the same second, whatever the files are named",
		setup: "true",
		async run(folder) {
			const odd = ["-rf", "a b", "it's", 'say "x"', "line\nend", "$(touch no)", "*", "é", "--", " 0f  x"];
			const quoted = odd.map((name) => `'./t/${name.replaceAll("'", "'\\''")}'`).join(" ");
			await folder.sh(`mkdir t && for f in ${quoted}; do head -c 200000 /dev/zero > "$f"; done; touch -d '2026-01-02 03:04:05' t/*  `);
			assert.deepEqual(await folder.sync(10_000), { put: odd.length, mkdir: 0, removed: 0, meta: false });
			folder.reads.length = 0;
			await folder.sh(`printf x | dd of='./t/$(touch no)' conv=notrunc 2>/dev/null && touch -d '2026-01-02 03:04:05' './t/$(touch no)'`);
			assert.deepEqual(await folder.sync(10_000 + RACY_MS), { put: 1, mkdir: 0, removed: 0, meta: false });
			assert.deepEqual(folder.reads, [["files.read", "t/$(touch no)"]]);
			assert.deepEqual(folder.sink.calls.at(-1), ["put", "t/$(touch no)", "200000 bytes"]);
			assert.deepEqual(await folder.sync(20_000), { put: 0, mkdir: 0, removed: 0, meta: false });
			assert.equal(folder.reads.length, 1, "settled: nothing read again");
		},
	},
	{
		name: "a same-ms same-size rewrite: not seen within 1 s of the listing that found the file racy, put once at the first sync 1 s after",
		setup: "true",
		async run(folder) {
			await folder.sh("printf aaaa > f");
			assert.deepEqual(await folder.sync(10_000), { put: 1, mkdir: 0, removed: 0, meta: false });
			// The same size and mtime as the listing read: the rewrite of a file within the clock's tick.
			await folder.sh('touch -r f "$OUT" && printf bbbb > f && touch -r "$OUT" f');
			assert.deepEqual(await folder.sync(10_000 + RACY_MS / 2), { put: 0, mkdir: 0, removed: 0, meta: false }, "not due yet");
			assert.deepEqual(await folder.sync(10_000 + RACY_MS), { put: 1, mkdir: 0, removed: 0, meta: false });
			assert.deepEqual(await folder.sync(20_000), { put: 0, mkdir: 0, removed: 0, meta: false });
			assert.deepEqual(folder.sink.calls, [
				["put", "f", "aaaa"],
				["put", "f", "bbbb"],
			]);
		},
	},
	{
		name: "a same-size rewrite in a push's own clock tick: put at the next sync; the pushed files that did not change are never read",
		setup: "true",
		async run(folder) {
			const file = (name, text) => ({ name, type: "file", mode: 0o644, body: Buffer.from(text) });
			await folder.push([file("f", "aaaa"), file("keep", "k"), { name: "d", type: "dir", mode: 0o755 }, file("d/g", "g")]);
			// The mtime a coarse clock (a jiffy) gives a write in the push's own tick: the ctime its extraction left on f.
			await folder.sh('t="$(stat -c %z f)" && printf bbbb > f && touch -d "$t" f');
			assert.deepEqual(await folder.sync(10_000), { put: 1, mkdir: 0, removed: 0, meta: false }, "the rewrite, seen");
			assert.deepEqual(await folder.sync(10_000 + RACY_MS), { put: 0, mkdir: 0, removed: 0, meta: false }, "the racy re-read finds the same bytes");
			assert.deepEqual(folder.sink.calls, [["put", "f", "bbbb"]]);
			assert.deepEqual(folder.reads, [["files.read", "f"], ["files.read", "f"]], "f and its racy re-read; keep and d/g, as pushed, are never read");
		},
	},
	{
		name: "a new tree: pulled as one tar, each file put once, an empty directory in it made once",
		setup: "printf t > top",
		async run(folder) {
			await folder.sh("mkdir -p n/a/b n/e && printf 1 > n/1 && printf 2 > n/a/2 && printf 3 > n/a/b/3");
			assert.deepEqual(await folder.sync(10_000), { put: 3, mkdir: 1, removed: 0, meta: false });
			assert.deepEqual(sorted(folder.sink.calls), [
				["mkdir", "n/e"],
				["put", "n/1", "1"],
				["put", "n/a/2", "2"],
				["put", "n/a/b/3", "3"],
			]);
			assert.deepEqual(folder.reads, [["tar.pull", "n"]]);
			assert.deepEqual(await folder.sync(10_000), { put: 0, mkdir: 0, removed: 0, meta: false });
		},
	},
	{
		name: "a file past the window, alone and in a new tree: each by tar.pull, to a sink that takes pieces in pieces of a chunk, byte for byte; a re-read of the same bytes puts nothing",
		pieces: true,
		setup: "true",
		async run(folder) {
			// 38,888,896 and 22,888,896 bytes: both past SYNC_WINDOW_BYTES.
			await folder.sh("seq 1 5000000 > big.txt && mkdir t && seq 1 3000000 > t/big.txt && printf s > t/small");
			assert.deepEqual(await folder.sync(10_000), { put: 3, mkdir: 0, removed: 0, meta: false });
			assert.deepEqual(sorted(folder.sink.calls), [
				["put", "t/small", "s"],
				["putStream", "big.txt", "38888896 bytes", seqHash(5_000_000)],
				["putStream", "t/big.txt", "22888896 bytes", seqHash(3_000_000)],
			]);
			assert.ok(folder.sink.largestPiece <= MAX_CHUNK_BYTES, `a piece of ${folder.sink.largestPiece} bytes`);
			assert.deepEqual(sorted(folder.reads), [
				["tar.pull", "big.txt"],
				["tar.pull", "t"],
			]);
			assert.deepEqual(await folder.sync(10_000 + RACY_MS), { put: 0, mkdir: 0, removed: 0, meta: false }, "the racy re-read finds the same bytes");
			assert.equal(folder.sink.calls.length, 3, "each change landed once");
		},
	},
	{
		// computerd runs under umask 077 where init on the exec path does (sync-folder.test.mjs starts it so): a mode the
		// extraction took from the umask would be recorded as the folder's own and written to the sink with the next change.
		name: "a push under any umask: a directory the tar names gets its own mode and one only a file's path names gets 0755, so the modes recorded are the user's alone",
		setup: "true",
		async run(folder) {
			const file = (name, text) => ({ name, type: "file", mode: 0o644, body: Buffer.from(text) });
			// The runner's push names every directory (synced-folder.ts); a push may also name a file alone.
			await folder.push([{ name: "named", type: "dir", mode: 0o755 }, file("named/a", "a"), { name: "private", type: "dir", mode: 0o700 }, file("unnamed/deep/b", "b")]);
			await folder.sh("chmod 0600 named/a");
			assert.deepEqual(await folder.sync(10_000), { put: 0, mkdir: 0, removed: 0, meta: true });
			assert.deepEqual(folder.sink.calls, [["meta", { modes: { "named/a": 0o600, private: 0o700 }, links: {} }]]);
		},
	},
];

/**
 * One case's folder under base through client: the shell its setup is (exec.run, in the folder, umask 022 so its modes
 * are the defaults, OUT a path outside it),
 * then a FolderSync on a fake sink with its baseline taken; sync(now) syncs at the runner's time now and answers counts.
 */
export async function folderOf(client, base, name, setup, { pieces = false } = {}) {
	const root = `${base}/${name}`;
	const sh = async (script) => {
		const ran = await client.call("exec.run", { argv: ["sh", "-c", `umask 022 && cd "$1" && ${script}`, "sh", root], env: { OUT: `${root}.out` }, timeoutMs: 30_000 });
		assert.equal(ran.ok, true, JSON.stringify(ran));
		const words = `${Buffer.from(ran.value.stdout, "base64")}${Buffer.from(ran.value.stderr, "base64")}`;
		assert.equal(ran.value.exitCode, 0, `${script}: ${words}`);
	};
	const made = await client.call("exec.run", { argv: ["sh", "-c", 'rm -rf "$1" && mkdir -p "$1" && chmod 0755 "$1"', "sh", root], timeoutMs: 30_000 });
	assert.equal(made.ok && made.value.exitCode, 0, JSON.stringify(made));
	await sh(setup);
	const sink = fakeSink({ pieces });
	const reads = [];
	let clock = 0;
	const engine = new FolderSync(counting(client, root, reads), sink, { root, now: () => clock });
	const baseline = await engine.baseline();
	assert.equal(baseline.ok, true, JSON.stringify(baseline));
	return {
		sh,
		/** The folder itself given `mode`: whether the computer's user can still enter it. */
		async chmod(mode) {
			const ran = await client.call("exec.run", { argv: ["sh", "-c", 'chmod "$2" "$1" && if test -x "$1"; then echo yes; fi', "sh", root, mode], timeoutMs: 30_000 });
			assert.equal(ran.ok && ran.value.exitCode, 0, JSON.stringify(ran));
			return Buffer.from(ran.value.stdout, "base64").toString() === "yes\n";
		},
		sink,
		reads,
		/** `entries` pushed into the folder as a runner pushes them (FolderSync.push), its baseline taken again. */
		async push(entries) {
			const pushed = await engine.push(entries);
			assert.equal(pushed.ok, true, JSON.stringify(pushed));
		},
		/** What a sync at `now` answered, a refusal among them. */
		async asked(now, options) {
			clock = now;
			return engine.sync(options);
		},
		async sync(now) {
			const synced = await this.asked(now);
			assert.equal(synced.ok, true, JSON.stringify(synced));
			return synced.value;
		},
	};
}
