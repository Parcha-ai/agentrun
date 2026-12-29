// The work the live checks measure a sandbox by: `node work.js <what> [--flag n]...`. One line of JSON per step on
// stdout ({"progress":...}), then {"result":...}. Amounts are the caller's, so a caller compares times of the same work.
//   cpu     --workers W --ms T       how much a fixed time holds: ops per worker count says how many CPUs are really there
//   cpu-fixed --workers W --units U  how long a fixed amount takes
//   memory  --mb M                   writes M MB, every 4 KiB page unlike the others, then reads every page back
//   memory-fixed --workers W --units U  copies between buffers larger than any cache
//   disk    --dir D --bytes B        writes B bytes that do not compress, syncs, then reads each back and compares
//   disk-fixed --dir D --units U     U files of 64 MB written and synced, one after the other
//   build-fixed --dir D --workers W --units U  U batches of short processes over small files, W at a time
//   files   --dir D --cycle C        a few files of cycle C, not synced; prints their sums
//   sums    --dir D                  the sum of every file there
import { execFileSync } from "node:child_process";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statfsSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

const MB = 1024 * 1024;
const CHUNK = 64 * MB;
const FILE_CHUNKS = 16;
const say = (value: unknown) => console.log(JSON.stringify(value));
const result = (value: unknown) => say({ result: value });

interface Job {
	kind: "cpu" | "memory";
	/** Stop after this long, or after this many units. */
	ms?: number;
	units?: number;
}

function labour({ kind, ms, units }: Job): number {
	const end = ms === undefined ? Infinity : performance.now() + ms;
	const most = units ?? Infinity;
	let done = 0;
	if (kind === "cpu") {
		const block = Buffer.alloc(64 * 1024, 7);
		while (done < most && performance.now() < end) {
			for (let i = 0; i < 16; i++) block.set(createHash("sha256").update(block).digest());
			done++;
		}
		return done;
	}
	const from = Buffer.alloc(CHUNK, 7);
	const to = Buffer.alloc(CHUNK);
	while (done < most && performance.now() < end) {
		from.copy(to);
		done++;
	}
	return done;
}

async function crew(workers: number, job: Job): Promise<{ ops: number; ms: number }> {
	const from = performance.now();
	const done = await Promise.all(Array.from({ length: workers }, () => new Promise<number>((resolve, reject) => {
		const worker = new Worker(fileURLToPath(import.meta.url), { workerData: job });
		worker.once("message", resolve);
		worker.once("error", reject);
	})));
	return { ops: done.reduce((sum, ops) => sum + ops, 0), ms: performance.now() - from };
}

/** Pages no compression or page sharing can fold: a random page, and the page's own number at its start. */
function memory(mb: number): void {
	const page = randomBytes(4096);
	const held: Buffer[] = [];
	const step = 256;
	for (let at = 0; at < mb; at += step) {
		const block = Buffer.allocUnsafe(Math.min(step, mb - at) * MB);
		for (let i = 0; i < block.length; i += 4096) {
			page.copy(block, i);
			block.writeUInt32LE((at * 256 + i / 4096) >>> 0, i);
		}
		held.push(block);
		if ((at / step) % 8 === 7) say({ progress: `${at + step} MB of memory written` });
	}
	let bad = 0;
	held.forEach((block, n) => {
		for (let i = 0; i < block.length; i += 4096) {
			if (block.readUInt32LE(i) !== (n * step * 256 + i / 4096) >>> 0 || block[i + 4095] !== page[4095]) bad++;
		}
	});
	result({ mb, badPages: bad });
}

const NOTHING = Buffer.alloc(CHUNK);
/** Chunk n of a key's stream: AES output, so it does not compress, made again to compare instead of being kept. */
const chunkOf = (key: Buffer, n: number, size: number): Buffer => {
	const iv = Buffer.alloc(16);
	iv.writeUInt32BE(n, 0);
	return createCipheriv("aes-128-ctr", key, iv).update(NOTHING.subarray(0, size));
};
const freeBytes = (dir: string): number => {
	const { bavail, bsize } = statfsSync(dir);
	return bavail * bsize;
};
/** Lets the kernel forget what it read or wrote, so a read comes from the disk. Root's alone: another user's is left. */
const forget = () => {
	try {
		writeFileSync("/proc/sys/vm/drop_caches", "3");
		return true;
	} catch {
		return false;
	}
};

function disk(dir: string, bytes: number): void {
	const key = randomBytes(16);
	const root = join(dir, "fill");
	rmSync(root, { recursive: true, force: true });
	mkdirSync(root, { recursive: true });
	const chunks = Math.ceil(bytes / CHUNK);
	const sizeOf = (n: number) => Math.min(CHUNK, bytes - n * CHUNK);
	const pathOf = (n: number) => join(root, String(Math.floor(n / FILE_CHUNKS)));
	const free = freeBytes(dir);
	let written = 0;
	let error: string | undefined;
	let fd: number | undefined;
	const from = performance.now();
	try {
		for (let n = 0; n < chunks; n++) {
			fd ??= openSync(pathOf(n), "w");
			const chunk = chunkOf(key, n, sizeOf(n));
			for (let at = 0; at < chunk.length; ) at += writeSync(fd, chunk, at);
			if (n % FILE_CHUNKS === FILE_CHUNKS - 1 || n === chunks - 1) {
				fsyncSync(fd);
				closeSync(fd);
				fd = undefined;
				say({ progress: `${((written + chunk.length) / 1e9).toFixed(1)} GB written and synced` });
			}
			written += chunk.length;
		}
	} catch (failed) {
		error = (failed as NodeJS.ErrnoException).code ?? String(failed);
		if (fd !== undefined) closeSync(fd);
	}
	const writeMs = performance.now() - from;
	const cold = forget();
	const readFrom = performance.now();
	let same = 0;
	let firstBad: number | undefined;
	const back = Buffer.allocUnsafe(CHUNK);
	const whole = Math.floor(written / CHUNK) + (error === undefined && written % CHUNK > 0 ? 1 : 0);
	for (let n = 0; n < whole; n++) {
		const size = sizeOf(n);
		const file = openSync(pathOf(n), "r");
		let got = 0;
		while (got < size) {
			const read = readSync(file, back, got, size - got, (n % FILE_CHUNKS) * CHUNK + got);
			if (read === 0) break;
			got += read;
		}
		closeSync(file);
		if (got === size && back.subarray(0, size).equals(chunkOf(key, n, size))) same += size;
		else firstBad ??= n;
		if (n % (FILE_CHUNKS * 4) === FILE_CHUNKS * 4 - 1) say({ progress: `${(same / 1e9).toFixed(1)} GB read back` });
	}
	const readMs = performance.now() - readFrom;
	rmSync(root, { recursive: true, force: true });
	result({ asked: bytes, free, written, readBack: same, writeMs, readMs, cold, ...(error === undefined ? {} : { error }), ...(firstBad === undefined ? {} : { firstBadChunk: firstBad }) });
}

function diskFixed(dir: string, units: number): void {
	const root = join(dir, "bench");
	mkdirSync(root, { recursive: true });
	const key = randomBytes(16);
	const chunk = chunkOf(key, 0, CHUNK);
	const from = performance.now();
	for (let n = 0; n < units; n++) {
		const fd = openSync(join(root, String(n % 8)), "w");
		for (let at = 0; at < chunk.length; ) at += writeSync(fd, chunk, at);
		fsyncSync(fd);
		closeSync(fd);
	}
	const ms = performance.now() - from;
	rmSync(root, { recursive: true, force: true });
	result({ units, ms });
}

/** How many small source files a build reads from, and how many steps one batch makes. */
const SOURCES = 400;
const STEPS = 8;
/** A batch: each step reads three sources and writes an object, by four short processes. $1 is the batch's number. */
const BATCH = `i=0; while [ $i -lt ${STEPS} ]; do n=$(($1 * ${STEPS} + i)); i=$((i + 1))
cat src/$((n % ${SOURCES})) src/$(((n * 7 + 1) % ${SOURCES})) src/$(((n * 13 + 2) % ${SOURCES})) | sort > out/$n.i && sha256sum < out/$n.i > out/$n.o && rm out/$n.i || exit 255; done`;
/** What a build asks of a machine, with only what the image holds: thousands of processes that each live a moment, and
 *  small files read and written. The sources are written first and all is removed after, neither of it in the time. */
function build(dir: string, workers: number, units: number): void {
	const root = join(dir, "build");
	rmSync(root, { recursive: true, force: true });
	for (const name of ["src", "out"]) mkdirSync(join(root, name), { recursive: true });
	for (let n = 0; n < SOURCES; n++) writeFileSync(join(root, "src", String(n)), randomBytes(6_000).toString("base64").replaceAll(/.{60}/g, "$&\n"));
	const batches = Array.from({ length: units }, (_, n) => `${n}\n`).join("");
	const from = performance.now();
	execFileSync("xargs", ["-P", String(workers), "-n", "1", "sh", "-c", BATCH, "sh"], { cwd: root, input: batches, stdio: ["pipe", "ignore", "inherit"], env: { PATH: process.env.PATH ?? "", LC_ALL: "C" } });
	const ms = performance.now() - from;
	const made = readdirSync(join(root, "out")).length;
	rmSync(root, { recursive: true, force: true });
	if (made !== units * STEPS) throw new Error(`the build made ${made} objects of ${units * STEPS}`);
	result({ units, ms });
}

const sumOf = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

async function main(): Promise<void> {
	const { positionals: [what], values } = parseArgs({ allowPositionals: true, options: { workers: { type: "string", default: "1" }, ms: { type: "string" }, units: { type: "string" }, mb: { type: "string" }, bytes: { type: "string" }, dir: { type: "string", default: "." }, cycle: { type: "string", default: "0" } } });
	const [workers, units, dir] = [Number(values.workers), Number(values.units), values.dir];
	if (what === "cpu") return result({ workers, ...(await crew(workers, { kind: "cpu", ms: Number(values.ms) })) });
	if (what === "cpu-fixed") return result({ workers, ...(await crew(workers, { kind: "cpu", units })) });
	if (what === "memory") return memory(Number(values.mb));
	if (what === "memory-fixed") return result({ workers, ...(await crew(workers, { kind: "memory", units })) });
	if (what === "disk") return disk(dir, Number(values.bytes));
	if (what === "disk-fixed") return diskFixed(dir, units);
	if (what === "build-fixed") return build(dir, workers, units);
	mkdirSync(dir, { recursive: true });
	if (what === "files") {
		for (const [name, size] of [["small", 100], ["page", 4096], ["large", 3 * MB]] as const) writeFileSync(join(dir, `${values.cycle}-${name}`), randomBytes(size));
		return result(Object.fromEntries(readdirSync(dir).filter((name) => name.startsWith(`${values.cycle}-`)).map((name) => [name, sumOf(join(dir, name))])));
	}
	if (what === "sums") return result(Object.fromEntries(readdirSync(dir).sort().map((name) => [name, sumOf(join(dir, name))])));
	throw new Error(`no such work: ${what}`);
}

if (isMainThread) await main();
else parentPort?.postMessage(labour(workerData as Job));
