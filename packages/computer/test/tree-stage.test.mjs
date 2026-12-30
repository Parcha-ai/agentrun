// tree-pieces, tree-next, tree-unstage and read-stage (src/hosted/scripts.ts) run for real, as a hosted computer runs them: root
// makes the tar of a tree as another user (setpriv) under a file-size limit, and the archive is read back with tar. What
// it holds (a hard link as a file of its own, a symlink as a link, sockets and pipes left out, names of every shape), the
// limit, a tree the user can't read, and a stage killed part way: after read-unstage, nothing of it is left. read-stage's
// copy is a file's bytes, at most its byte cap of them, however large the file has grown. A copy of either is the
// calling user's alone (0400), in a directory root's alone that any user may pass through (0711): the daemon's user can
// neither read nor write it, nor list or add to the directory, and a stage whose calling user is the daemon's fails.
// Linux alone, with GNU tar, setpriv, a find with -printf, root or passwordless sudo, and a temp directory another user
// may pass through, as the box image and CI have; elsewhere it is skipped.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";

const { readStage, treeNext, treePieces, treeUnstage } = await import("../dist/hosted/scripts.js");

// The trees and files the tests write are read by the daemon's user (nobody, below), whatever umask the tests run under.
process.umask(0o022);

const root = process.getuid?.() === 0;
const works = (command, args) => spawnSync(command, args, { stdio: "ignore" }).status === 0;
/** Whether another user may pass through dir and every directory above it (each one's other-x bit). */
const open = (dir) => {
	for (let at = dir; ; at = dirname(at)) {
		if ((statSync(at).mode & 0o001) === 0) return false;
		if (at === dirname(at)) return true;
	}
};
const SKIP = (() => {
	if (process.platform !== "linux") return "tree-pieces runs on Linux";
	if (!/GNU tar/.test(spawnSync("tar", ["--version"], { encoding: "utf8" }).stdout ?? "")) return "no GNU tar";
	if (!works("setpriv", ["--version"])) return "no setpriv";
	if (!works("find", [".", "-maxdepth", "0", "-printf", "%P"])) return "no find with -printf";
	if (!root && !works("sudo", ["-n", "true"])) return "neither root nor passwordless sudo";
	if (!open(tmpdir())) return `the temp directory ${tmpdir()} is closed to other users`;
	return false;
})();
/** The kill row's own: a sudo that grants some commands without a password may not grant this one, and the stage would then
 *  sit blocked for good. */
const KILL_SKIP = SKIP || (!root && !works("sudo", ["-n", "kill", "-0", "1"]) ? "no passwordless sudo for kill" : false);

/** argv run as root: directly where the tests are root, else through sudo -n. */
const asRoot = (argv, options = {}) => execFileSync(root ? argv[0] : "sudo", root ? argv.slice(1) : ["-n", ...argv], options);
// The daemon's user the stage reads as: nobody, never the tests' own (the calling user, whom the copy is given to, and
// a stage refuses a calling user who is the daemon's), and never root (root reads any directory, so a tree it can't read
// needs a user who isn't root). The work directory is open to it.
const uid = "65534";
const gid = "65534";
// The calling user: the tests' own, who runs each script, which takes root through sudo -n where it isn't root.
const caller = String(process.getuid?.());
const callerGid = String(process.getgid?.());

const work = SKIP ? "" : mkdtempSync(join(tmpdir(), "tree-stage-"));
if (work) chmodSync(work, 0o755);
after(() => {
	if (work) asRoot(["rm", "-rf", "--", work]);
});

let n = 0;
/** A new directory for copies, made by the test (the script makes it root's, 0711, so it is listed as root). */
const copies = () => {
	const dir = join(work, `copies-${++n}`);
	mkdirSync(dir);
	return dir;
};
/** The names in dir, read as root. */
const listed = (dir) => asRoot(["ls", "-A", "--", dir], { encoding: "utf8" }).split("\n").filter(Boolean);
/** path's owner and mode, as `uid:gid mode` (stat's %a, octal, no leading zero), read as root. */
const modeOf = (path) => asRoot(["stat", "-c", "%u:%g %a", "--", path], { encoding: "utf8" }).trim();
/** argv's exit status, run as the daemon's user with no supplementary groups. */
const asDaemonUser = (argv) => {
	const as = ["setpriv", `--reuid=${uid}`, `--regid=${gid}`, "--clear-groups", "--", ...argv];
	return spawnSync(root ? as[0] : "sudo", root ? as.slice(1) : ["-n", ...as], { stdio: "ignore" }).status;
};

/** The script of argv run to its end: its exit code, stderr and stdout. */
const run = (argv) =>
	new Promise((done) => {
		const child = spawn(argv[0], argv.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		child.stdout.on("data", (bytes) => (out += bytes));
		let err = "";
		child.stderr.on("data", (bytes) => (err += bytes));
		child.on("close", (code) => done({ code, err, out: out.trim() }));
	});

const MB = 1024 * 1024;
/** argv with a directory of stand-ins first in its PATH, and in the PATH of what it runs through sudo. */
const withBin = (bin, argv) => {
	const path = `PATH=${bin}:/usr/sbin:/usr/bin:/sbin:/bin`;
	writeFileSync(join(bin, "sudo"), `#!/bin/sh\n[ "$1" = -n ] && shift\nexec /usr/bin/sudo -n env "${path}" "$@"\n`, { mode: 0o755 });
	return ["env", path, ...argv];
};
/** The processes whose arguments name dir. */
const at = (dir) => {
	const found = [];
	for (const entry of readdirSync("/proc")) {
		if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
		try {
			if (readFileSync(`/proc/${entry}/cmdline`, "utf8").includes(dir)) found.push(Number(entry));
		} catch {
			// it ended while the scan ran
		}
	}
	return found;
};
/** Nothing of the pieces under dir is left: no file, and, once the cutting has seen it, no process. */
async function nothingAt(dir, what = "nothing left") {
	for (const end = Date.now() + 10_000; (at(dir).length > 0 || listed(dir).length > 0) && Date.now() < end; ) await new Promise((done) => setTimeout(done, 50));
	assert.deepEqual(listed(dir), [], what);
	assert.deepEqual(at(dir), [], `${what}: no process of it runs on`);
}
/**
 * The tar of path as tree-pieces and tree-next give it, in pieces of `bytes`: the last command's exit code and stderr,
 * how many pieces came, and `tar`, a file of all of them in order. `bin`: stand-ins for the machine's programs.
 * `meanwhile(piece, dir)` runs once the first piece is there. Nothing of it may be left after.
 */
async function staged(path, { bytes = 64 * MB, who = [uid, gid], bin, meanwhile = () => {} } = {}) {
	const dir = copies();
	const pieces = join(dir, "tar");
	const tar = join(work, `tar-${++n}`);
	const parts = [];
	const first = treePieces(...who, path, pieces, bytes, 60);
	let ran = await run(bin === undefined ? first : withBin(bin, first));
	for (let k = 1; ran.code === 0 && ran.out !== "none"; ) {
		if (ran.out !== "wait") {
			assert.match(ran.out, /^(more|last)$/);
			const part = readFileSync(join(pieces, String(k)));
			assert.ok(ran.out === "last" ? part.length > 0 && part.length <= bytes : part.length === bytes, `piece ${k} of ${part.length} bytes`);
			parts.push(part);
			if (k === 1) await meanwhile(join(pieces, "1"), pieces);
			if (ran.out === "last") break;
			k++;
		}
		ran = await run(treeNext(pieces, k));
	}
	const removed = await run(treeUnstage(pieces));
	assert.equal(removed.code, 0, removed.err);
	await nothingAt(dir);
	writeFileSync(tar, Buffer.concat(parts));
	return { code: ran.code, err: ran.err, pieces: parts.length, tar };
}

/** The archive's entries, in order: [type, name, link target]. */
const entries = (archive) => {
	const listed = asRoot(["tar", "--quoting-style=literal", "-tvf", archive], { encoding: "utf8", env: { ...process.env, LC_ALL: "C.UTF-8" } });
	const names = asRoot(["tar", "--quoting-style=literal", "-tf", archive], { encoding: "utf8", env: { ...process.env, LC_ALL: "C.UTF-8" } }).split("\n").filter(Boolean);
	return listed
		.split("\n")
		.filter(Boolean)
		.map((line, i) => [line[0], names[i], line.includes(" -> ") ? line.slice(line.indexOf(" -> ") + 4) : undefined]);
};
const contentOf = (archive, name) => asRoot(["tar", "-xOf", archive, "--", name], { encoding: "utf8" });

const LONG = `${"n".repeat(150)}.txt`;
const NAMES = ["with space.txt", "-dash", "ünï.txt", `q'uote".txt`, LONG];

/** A tree of every kind of entry. */
function treeOf() {
	const tree = join(work, `tree-${++n}`);
	mkdirSync(join(tree, "sub"), { recursive: true });
	mkdirSync(join(tree, "empty"));
	writeFileSync(join(tree, "a.txt"), "a\n");
	writeFileSync(join(tree, "sub", "b.txt"), "b\n");
	writeFileSync(join(tree, "h1"), "linked\n");
	linkSync(join(tree, "h1"), join(tree, "h2"));
	symlinkSync("a.txt", join(tree, "l1"));
	symlinkSync("/nonexistent/target", join(tree, "l2"));
	for (const name of NAMES) writeFileSync(join(tree, name), `${name}\n`);
	execFileSync("mkfifo", [join(tree, "fifo")]);
	execFileSync("python3", ["-c", "import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])", join(tree, "sock")]);
	return tree;
}

test("tree-pieces' tar of a directory holds each entry the user can read: a hard link as a file of its own, a symlink as a link, names of every shape; sockets and pipes are left out", { skip: SKIP }, async () => {
	const { code, err, tar: copy } = await staged(treeOf());
	assert.equal(code, 0, err);
	const got = entries(copy);
	const byName = new Map(got.map(([type, name, target]) => [name, { type, target }]));
	assert.deepEqual(
		[...byName.keys()].sort(),
		["a.txt", "empty/", "h1", "h2", "l1", "l2", "sub/", "sub/b.txt", ...NAMES].sort(),
		"every file, directory and link, named relative to the tree; no socket, no pipe",
	);
	assert.deepEqual([byName.get("h1").type, byName.get("h2").type], ["-", "-"], "a hard link is a file of its own");
	assert.equal(contentOf(copy, "h2"), "linked\n");
	assert.deepEqual([byName.get("l1").type, byName.get("l1").target], ["l", "a.txt"]);
	assert.deepEqual([byName.get("l2").type, byName.get("l2").target], ["l", "/nonexistent/target"], "a link is never followed");
	for (const name of NAMES) assert.equal(contentOf(copy, name), `${name}\n`, name);
});

test("tree-pieces' tar of a file is one entry named for it", { skip: SKIP }, async () => {
	const tree = treeOf();
	const { code, err, tar } = await staged(join(tree, "a.txt"));
	assert.equal(code, 0, err);
	assert.deepEqual(entries(tar), [["-", "a.txt", undefined]]);
});

test("tree-pieces' tar of a file still being written holds it as it was when tar opened it: a file that only grew fails no copy", { skip: SKIP }, async () => {
	const file = join(work, `growing-${++n}.bin`);
	const before = 64 * 1024 * 1024;
	writeFileSync(file, Buffer.alloc(before, 7));
	// Grows without a pause from before the stage starts until after it ends, so tar always sees it change.
	const writer = spawn("sh", ["-c", 'while :; do printf more >> "$1"; done', "sh", file], { stdio: "ignore" });
	const ended = new Promise((done) => writer.on("close", done));
	let copy;
	try {
		while (statSync(file).size === before) await new Promise((done) => setTimeout(done, 5));
		const { code, err, tar, pieces } = await staged(file, { bytes: 10 * MB });
		assert.equal(code, 0, err);
		assert.equal(err, "");
		assert.equal(pieces, 7);
		copy = tar;
	} finally {
		writer.kill("SIGKILL");
		await ended;
	}
	const [, , size] = asRoot(["tar", "-tvf", copy], { encoding: "utf8" }).trim().split(/\s+/);
	assert.ok(Number(size) > before && Number(size) <= statSync(file).size, `the tar holds ${size} bytes of it`);
	const held = asRoot(["sh", "-c", 'tar -xOf "$1" | cmp -n "$2" - "$3" && tar -xOf "$1" | wc -c', "sh", copy, size, file], { encoding: "utf8" });
	assert.equal(held.trim(), size, "every byte its header names is there, as the file has it");
});

test("tree-pieces fails, and leaves nothing, where tar says anything else of a file: one that shrank is padded with zeros", { skip: SKIP }, async () => {
	const file = join(work, `shrank-${++n}.bin`);
	writeFileSync(file, "s\n");
	const changed = "tar: x: file changed as we read it";
	const shrank = "tar: x: File shrank by 5 bytes; padding with zeros";
	// A file that went is passed over (the row below), but not beside another word, nor where tar did not come to its end.
	const gone = "tar: y: Cannot stat: No such file or directory";
	const ended = "tar: Exiting with failure status due to previous errors";
	for (const [said, status] of [[[shrank], 1], [[shrank, changed], 1], [[changed], 2], [[], 2], [[shrank, gone, ended], 2], [[gone], 2], [[gone], 137], [[gone, ended], 137]]) {
		const bin = join(work, `bin-${++n}`);
		mkdirSync(bin);
		writeFileSync(join(bin, "tar"), `#!/bin/sh\necho tar\n${said.map((line) => `echo "${line}" >&2\n`).join("")}exit ${status}\n`, { mode: 0o755 });
		const { code, err, pieces } = await staged(file, { bin });
		assert.notEqual(code, 0, `exit ${status}: ${said.join(" / ")}`);
		assert.equal(pieces, 0, "no piece of it is given");
		if (said.length > 0 && said[0] !== gone) assert.equal(err.trim(), said[0], "tar's own words come through");
	}
});

test("tree-pieces cuts a tar of any size: whole and in order, whether its last piece is short or full, and no more than two pieces of it lie in the machine", { skip: SKIP }, async () => {
	const big = join(work, `big-${++n}`);
	mkdirSync(big);
	for (const [name, size] of [["one.bin", 5 * MB + 17], ["two.bin", 3 * MB], ["three.bin", 10]]) writeFileSync(join(big, name), Buffer.from(Uint32Array.from({ length: size / 4 }, (_, i) => i * 2654435761 + size).buffer));
	const whole = await staged(big);
	assert.equal(whole.code, 0, whole.err);
	assert.equal(whole.pieces, 1);
	const size = statSync(whole.tar).size;
	for (const bytes of [MB, size / 2, size]) {
		let most = 0;
		const cut = await staged(big, { bytes, meanwhile: async (_, pieces) => {
			// Longer than the rest would take to be cut, were it not to wait.
			await new Promise((done) => setTimeout(done, 400));
			most = listed(pieces).filter((name) => /^\d+$|^part$/.test(name)).length;
		} });
		assert.equal(cut.code, 0, cut.err);
		assert.equal(cut.pieces, Math.ceil(size / bytes));
		assert.ok(most <= 2, `${most} pieces at once`);
		for (const name of ["one.bin", "two.bin", "three.bin"]) assert.equal(Buffer.compare(asRoot(["tar", "-xOf", cut.tar, "--", name], { maxBuffer: 64 * MB }), readFileSync(join(big, name))), 0, `${name} in pieces of ${bytes}`);
	}
});

test("tree-pieces fails, and leaves nothing, for a tree with a directory the user can't read", { skip: SKIP }, async () => {
	const tree = treeOf();
	mkdirSync(join(tree, "closed"));
	writeFileSync(join(tree, "closed", "secret"), "s\n");
	chmodSync(join(tree, "closed"), 0o000);
	const refused = await staged(tree);
	chmodSync(join(tree, "closed"), 0o755);
	assert.notEqual(refused.code, 0, "a directory the user can't read fails the tar");
	assert.equal(refused.pieces, 0);
});

test("tree-pieces fails, and leaves nothing, where the machine has no room for a piece", { skip: SKIP }, async () => {
	const tree = join(work, `room-${++n}`);
	mkdirSync(tree);
	writeFileSync(join(tree, "a.bin"), Buffer.alloc(4 * MB, 3));
	// A head that writes part of the second piece and then has no room, as on a full disk.
	const bin = join(work, `bin-${++n}`);
	mkdirSync(bin);
	writeFileSync(join(bin, "head"), `#!/bin/sh\nif mkdir ${bin}/once 2>/dev/null; then exec /usr/bin/head "$@"; fi\n/usr/bin/head -c 1000\necho "head: error writing: No space left on device" >&2\nexit 1\n`, { mode: 0o755 });
	chmodSync(bin, 0o777);
	const { code, err, pieces } = await staged(tree, { bytes: MB, bin });
	assert.notEqual(code, 0);
	assert.match(err, /no space left for a piece of it/);
	assert.equal(pieces, 1, "the short second piece is never given");
});

test("tree-pieces fails, and leaves nothing, where find fails part way though tar made a tar of the names it gave", { skip: SKIP }, async () => {
	const tree = treeOf();
	// A find that gives one name and fails: tar of that name alone succeeds, so the stage's status is find's too.
	const bin = join(work, `bin-${++n}`);
	mkdirSync(bin);
	writeFileSync(join(bin, "find"), "#!/bin/sh\nprintf 'a.txt\\0'\nexit 1\n", { mode: 0o755 });
	const { code, pieces } = await staged(tree, { bin });
	assert.notEqual(code, 0, "find's failure fails the tar");
	assert.equal(pieces, 0);
});

test("tree-pieces of a directory keeps a tar some of whose files were written to while it was read: of each the bytes of the size it had, and every other entry whole", { skip: SKIP }, async () => {
	const tree = join(work, `grown-${++n}`);
	mkdirSync(tree);
	const first = Buffer.alloc(8 * 1024 * 1024, "first ");
	writeFileSync(join(tree, "a.log"), first);
	writeFileSync(join(tree, "d.log"), first);
	for (const name of ["b.txt", "c.txt"]) writeFileSync(join(tree, name), `${name}\n`);
	// Whichever tar reads first is part way read, and written to; the other is written to for as long as the stage runs.
	const writer = spawn("sh", ["-c", 'while :; do printf more >> "$1"; printf more >> "$2"; done', "sh", join(tree, "a.log"), join(tree, "d.log")], { stdio: "ignore" });
	const ended = new Promise((done) => writer.on("close", done));
	const { code, err, tar: archive } = await staged(tree, { bytes: MB, meanwhile: () => new Promise((done) => setTimeout(done, 200)) }).finally(() => writer.kill("SIGKILL"));
	await ended;
	assert.equal(code, 0, err);
	assert.equal(err, "");
	for (const name of ["a.log", "d.log"]) {
		const held = asRoot(["tar", "-xOf", archive, "--", name], { maxBuffer: 64 * 1024 * 1024 });
		assert.ok(held.length >= first.length && held.length < statSync(join(tree, name)).size, `${name}: written to after its header`);
		assert.equal(Buffer.compare(held, readFileSync(join(tree, name)).subarray(0, held.length)), 0, `${name}: as it stood at its header`);
	}
	for (const name of ["b.txt", "c.txt"]) assert.equal(asRoot(["tar", "-xOf", archive, "--", name], { encoding: "utf8" }), `${name}\n`, "nothing after it is shifted");
});

test("tree-pieces fails where a file shrank while it was read, and says so", { skip: SKIP }, async () => {
	const tree = join(work, `shrunk-${++n}`);
	mkdirSync(tree);
	writeFileSync(join(tree, "a.log"), Buffer.alloc(8 * 1024 * 1024, 1));
	// tar waits part way through it, for the pieces cut so far to be taken.
	const { code, err } = await staged(tree, { bytes: MB, meanwhile: () => truncateSync(join(tree, "a.log"), 10) });
	assert.notEqual(code, 0);
	assert.match(err, /shrank by/);
});

test("tree-pieces fails, and leaves nothing, with a tar that does not know the warning option", { skip: SKIP }, async () => {
	const bin = join(work, `bin-${++n}`);
	mkdirSync(bin);
	writeFileSync(join(bin, "tar"), '#!/bin/sh\nfor a in "$@"; do case $a in --warning*) echo "tar: unrecognized option $a" >&2; exit 1;; esac; done\nexec /usr/bin/tar "$@"\n', { mode: 0o755 });
	const { code, pieces } = await staged(treeOf(), { bin });
	assert.notEqual(code, 0);
	assert.equal(pieces, 0);
});

/** The pids under pid (its children, theirs, and so on), from /proc. */
function descendants(pid) {
	const parent = new Map();
	for (const entry of readdirSync("/proc")) {
		if (!/^\d+$/.test(entry)) continue;
		try {
			const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
			parent.set(Number(entry), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]));
		} catch {
			// it ended while the scan ran
		}
	}
	const found = [];
	const walk = (of) => {
		for (const [child, up] of parent) if (up === of) found.push(child), walk(child);
	};
	walk(pid);
	return found;
}

test("a tree-pieces killed part way, its command alone or all of it, leaves nothing past tree-unstage", { skip: KILL_SKIP }, async () => {
	const tree = join(work, `killed-${++n}`);
	mkdirSync(tree);
	writeFileSync(join(tree, "a.bin"), Buffer.alloc(8 * MB, 5));
	for (const all of [false, true]) {
		const dir = copies();
		const pieces = join(dir, "tar");
		// A find that never ends: the command waits for its first piece until it is killed, as one past its bound in time is.
		const bin = join(work, `bin-${++n}`);
		mkdirSync(bin);
		writeFileSync(join(bin, "find"), "#!/bin/sh\nexec sleep 600\n", { mode: 0o755 });
		const argv = withBin(bin, treePieces(uid, gid, tree, pieces, MB, 60));
		const child = spawn(argv[0], argv.slice(1), { stdio: "ignore" });
		const ended = new Promise((done) => child.on("close", done));
		for (const end = Date.now() + 5_000; !(at(dir).length > 0 && listed(dir).length > 0 && listed(pieces).includes("part")) && Date.now() < end; ) await new Promise((done) => setTimeout(done, 20));
		assert.ok(listed(pieces).includes("part"), "the cutting is at work");
		const pids = all ? at(dir) : [...descendants(child.pid), child.pid].filter((pid) => at(dir).includes(pid));
		spawnSync(root ? "kill" : "sudo", [...(root ? [] : ["-n", "kill"]), "-KILL", ...pids.map(String)], { stdio: "ignore" });
		await ended;
		const removed = await run(treeUnstage(pieces));
		assert.equal(removed.code, 0, removed.err);
		await nothingAt(dir, all ? "all of it killed" : "its command killed");
	}
});

test("pieces no one asks for any more are taken away by the machine itself, and a tree-next after that fails", { skip: SKIP }, async () => {
	const tree = join(work, `idle-${++n}`);
	mkdirSync(tree);
	writeFileSync(join(tree, "a.bin"), Buffer.alloc(8 * MB, 5));
	const dir = copies();
	const pieces = join(dir, "tar");
	const { code, err, out } = await run(treePieces(uid, gid, tree, pieces, MB, 1));
	assert.equal(code, 0, err);
	assert.equal(out, "more");
	await nothingAt(dir, "a runner that is gone");
	const next = await run(treeNext(pieces, 2));
	assert.notEqual(next.code, 0);
	assert.match(next.err, /the tar was taken away/);
});

test("tree-pieces leaves out a file or a directory that goes while the tar is made, whether find listed it or tar was about to read it, and gives all else whole; a tree that goes itself fails", { skip: SKIP }, async () => {
	const tree = join(work, `goes-${++n}`);
	for (const name of ["a", "gone", "z"]) mkdirSync(join(tree, name), { recursive: true });
	const names = [];
	for (const [at, name] of ["a", "gone", "z"].entries()) for (let i = 0; i < 12; i++) {
		names.push(`${name}/${i}.bin`);
		writeFileSync(join(tree, name, `${i}.bin`), Buffer.alloc(MB / 2, 65 + at * 12 + i));
	}
	const { code, err, tar, pieces } = await staged(tree, { bytes: MB, meanwhile: () => {
		// Two pieces of some eighteen are cut: tar has most of the names still before it.
		rmSync(join(tree, "gone"), { recursive: true });
		for (let i = 0; i < 12; i += 2) for (const name of ["a", "z"]) rmSync(join(tree, name, `${i}.bin`));
	} });
	assert.equal(code, 0, err);
	assert.ok(pieces > 6, `${pieces} pieces`);
	const held = new Set(entries(tar).filter(([type]) => type === "-").map(([, name]) => name));
	assert.ok(held.size < names.length, "some went before tar reached them");
	for (const name of names.filter((each) => !each.startsWith("gone/") && Number(/(\d+)\.bin/.exec(each)[1]) % 2 === 1)) {
		assert.ok(held.has(name), name);
		assert.equal(Buffer.compare(asRoot(["tar", "-xOf", tar, "--", name], { maxBuffer: 64 * MB }), readFileSync(join(tree, name))), 0, name);
	}
	const all = await staged(tree, { bytes: MB, meanwhile: () => rmSync(tree, { recursive: true }) });
	assert.notEqual(all.code, 0);
});

/** The bytes of a copy, root's alone. */
const copied = (copy) => asRoot(["cat", "--", copy], { maxBuffer: 64 * 1024 * 1024 });

test("read-stage copies a file the user can read whole, byte for byte, when it is within the cap", { skip: SKIP }, async () => {
	const file = join(work, `file-${++n}.bin`);
	const bytes = Buffer.alloc(3 * 1024 * 1024 + 7);
	for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
	writeFileSync(file, bytes);
	const dir = copies();
	const { code, err } = await run(readStage(uid, gid, file, join(dir, "copy"), bytes.length + 1));
	assert.equal(code, 0, err);
	assert.equal(Buffer.compare(copied(join(dir, "copy")), bytes), 0, "every byte, in order");
});

test("read-stage copies at most its cap of a file that grew after its size was read: a copy is never larger than the cap", { skip: SKIP }, async () => {
	// The size the first chunk reported, then the file grown far past it (a sparse file costs the writer nothing): the
	// copy, made from the file as it is now, holds the cap's bytes and stops there.
	const file = join(work, `grown-${++n}.bin`);
	writeFileSync(file, Buffer.alloc(1024 * 1024 + 3, 7));
	const cap = 1024 * 1024 + 4;
	truncateSync(file, 256 * 1024 * 1024);
	const dir = copies();
	const { code, err } = await run(readStage(uid, gid, file, join(dir, "copy"), cap));
	assert.equal(code, 0, err);
	const size = Number(asRoot(["stat", "-c", "%s", "--", join(dir, "copy")], { encoding: "utf8" }).trim());
	assert.equal(size, cap, "the copy stops at the cap, not at the file's 256 MiB");
});

test("read-stage fails, and leaves nothing, for a file the user can't read", { skip: SKIP }, async () => {
	const file = join(work, `closed-${++n}.bin`);
	writeFileSync(file, "secret\n");
	chmodSync(file, 0o000);
	const dir = copies();
	const refused = await run(readStage(uid, gid, file, join(dir, "copy"), 1024));
	chmodSync(file, 0o644);
	assert.notEqual(refused.code, 0, "the user's open is refused");
	assert.deepEqual(listed(dir), [], "nothing left");
});

/**
 * copy, as a stage left it: the calling user's (the tests' own, who ran the script, as the vendor's exec and its toolbox
 * run as one user) and readable by it directly, 0400, in a directory root's alone that any user may pass through (0711).
 * The daemon's user can't read the copy, write it, list the directory or add to it.
 */
function onlyTheCallers(dir, copy, names = /^copy$/) {
	assert.equal(modeOf(copy), `${caller}:${callerGid} 400`, "the copy is the calling user's, read-only to it, and no one else's");
	assert.equal(modeOf(dir), "0:0 711", "the directory is root's, writable by root alone, and passable by any user");
	const bytes = readFileSync(copy);
	assert.ok(bytes.length > 0, "the calling user opens the copy by its name, as the vendor's download does");
	assert.notEqual(asDaemonUser(["cat", "--", copy]), 0, "the daemon's user can't read the copy");
	assert.notEqual(asDaemonUser(["sh", "-c", 'printf x >> "$1"', "sh", copy]), 0, "the daemon's user can't write the copy");
	assert.notEqual(asDaemonUser(["ls", "--", dir]), 0, "the daemon's user can't list the directory");
	assert.notEqual(asDaemonUser(["touch", "--", join(dir, "planted")]), 0, "the daemon's user can't add to the directory");
	assert.deepEqual(listed(dir).filter((name) => !names.test(name)), [], "nothing else is in its directory");
	return bytes;
}

test("read-stage's copy is the calling user's alone, 0400, in a directory root's alone (0711): the daemon's user can neither read nor write it, nor list or add to the directory", { skip: SKIP }, async () => {
	const file = join(work, `owned-${++n}.bin`);
	writeFileSync(file, "the daemon's user reads this\n");
	const dir = copies();
	const copy = join(dir, "copy");
	const { code, err } = await run(readStage(uid, gid, file, copy, 1024));
	assert.equal(code, 0, err);
	assert.equal(onlyTheCallers(dir, copy).toString(), "the daemon's user reads this\n");
});

test("tree-pieces' tar is the calling user's alone, 0400, in a directory root's alone (0711): the daemon's user can neither read nor write it, nor list or add to the directory", { skip: SKIP }, async () => {
	const { code, err, tar } = await staged(treeOf(), { meanwhile: (piece, pieces) => {
		onlyTheCallers(pieces, piece, /^(1|asked|end|ending|err|found|status)$/);
		for (const name of ["err", "asked"]) assert.notEqual(asDaemonUser(["cat", "--", join(pieces, name)]), 0, `the daemon's user can't read ${name}`);
	} });
	assert.equal(code, 0, err);
	assert.equal(contentOf(tar, "a.txt"), "a\n");
});

test("a stage whose calling user is the daemon's user fails, and leaves nothing: no copy is ever the daemon's user's", { skip: SKIP }, async () => {
	const file = join(work, `self-${++n}.bin`);
	writeFileSync(file, "s\n");
	const read = copies();
	const refused = await run(readStage(caller, callerGid, file, join(read, "copy"), 1024));
	assert.notEqual(refused.code, 0, "read-stage refuses");
	assert.deepEqual(listed(read), [], "nothing left");
	const tarred = await staged(treeOf(), { who: [caller, callerGid] });
	assert.notEqual(tarred.code, 0, "tree-pieces refuses");
	assert.equal(tarred.pieces, 0);
});
