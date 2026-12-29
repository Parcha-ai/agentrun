// Check 1: the size asked for is really there. Each part is used, not only read: CPUs by how much more work all of them
// do than one, memory by writing nearly all of it, the disk by writing past any smaller limit and reading it all back.
import type { LiveCheck, LiveOptions } from "../check.js";
import { round } from "../check.js";
import { GUEST_DIR, install, program } from "../guest.js";
import { DENY } from "../vendor.js";

/** N vCPUs are threads, two to a core, so N of them do less than N times one's work. A quota of half the CPUs does half,
 *  and a little over in a short burst. */
const CPU_SHARE = 0.53;
/** The kernel and its tables take a part of the memory asked for before MemTotal counts it. */
const MEMORY_SEEN = 0.9;
/** How much is written, of MemTotal and of what is free: the rest stays for the kernel, Archil's agent and Node. */
const MEMORY_WRITTEN = { total: 0.88, free: 0.95 };
/** The least of the memory asked for that must have been written: less, because less was free, is not the size asked for. */
const MEMORY_USED = 0.75;

interface DiskResult {
	asked: number;
	free: number;
	written: number;
	readBack: number;
	writeMs: number;
	readMs: number;
	cold: boolean;
	error?: string;
}

const size = ({ cpus, memoryGb }: LiveOptions) => ({ cpus, memoryGb });

export const sizeCheck: LiveCheck = {
	id: "size",
	n: 1,
	title: "Size",
	mark: "the CPUs, memory and disk asked for (8 vCPUs, 16 GB, 50 GB) are really usable",
	plan: (o) => ({ makes: "one sandbox of the full size, its disk filled once", sandboxes: 1, peak: 1, size: size(o), diskGb: o.diskGb, minutes: 10, limitMinutes: 45 }),
	async run({ lab, options, log }) {
		const box = await lab.create("size", size(options), { network: DENY });
		await install(box);
		const { stdout } = await box.exec("nproc; awk '/^MemTotal|^MemAvailable/ {print $2}' /proc/meminfo; df -B1 --output=size,avail / | tail -1");
		const [nproc = 0, memTotalKb = 0, memFreeKb = 0] = stdout.split("\n").map(Number);
		const disk = (stdout.split("\n")[3] ?? "").trim().split(/\s+/).map(Number);
		log(`it says ${nproc} CPUs, ${round(memTotalKb / 1024 / 1024)} GiB of memory, a disk of ${round((disk[0] ?? 0) / 1e9)} GB with ${round((disk[1] ?? 0) / 1e9)} GB free`);

		const one = await program<{ ops: number; ms: number }>(box, "work.js cpu --workers 1 --ms 4000");
		const all = await program<{ ops: number; ms: number }>(box, `work.js cpu --workers ${options.cpus} --ms 4000`);
		const ratio = all.ops / one.ops;
		log(`${options.cpus} workers do ${round(ratio)} times one's work`);

		const wantMb = Math.floor(Math.min(memTotalKb * MEMORY_WRITTEN.total, memFreeKb * MEMORY_WRITTEN.free) / 1024);
		const memory = await program<{ mb: number; badPages: number }>(box, `work.js memory --mb ${wantMb}`, log, { timeoutMs: 600_000 }).catch((error: unknown) => ({ mb: 0, badPages: 0, error: String(error).slice(0, 300) }));
		log(`${memory.mb} MB of memory written and read back`);

		const bytes = Math.round(options.diskGb * 1e9);
		const filled = await program<DiskResult>(box, `work.js disk --dir ${GUEST_DIR} --bytes ${bytes}`, log, { timeoutMs: 2_400_000 });

		const wrong: string[] = [];
		if (nproc < options.cpus) wrong.push(`${nproc} CPUs, not ${options.cpus}`);
		if (ratio < options.cpus * CPU_SHARE) wrong.push(`${options.cpus} workers do only ${round(ratio)} times one's work`);
		if (memTotalKb / 1024 / 1024 < options.memoryGb * MEMORY_SEEN) wrong.push(`${round(memTotalKb / 1024 / 1024)} GiB of memory, not ${options.memoryGb}`);
		if (memory.mb === 0 || memory.badPages > 0) wrong.push(`${wantMb} MB of memory could not be written and read back`);
		else if (memory.mb < options.memoryGb * 1024 * MEMORY_USED) wrong.push(`only ${memory.mb} MB of memory was free to write, of ${options.memoryGb} GB`);
		if (filled.written < bytes) wrong.push(`the disk took ${round(filled.written / 1e9)} GB of ${options.diskGb} (${filled.error ?? "short"})`);
		if (filled.readBack < filled.written && filled.error === undefined) wrong.push(`only ${round(filled.readBack / 1e9)} GB came back as written`);
		const rate = (count: number, ms: number) => (ms > 0 ? Math.round(count / 1e6 / (ms / 1000)) : 0);
		return {
			status: wrong.length > 0 ? "fail" : "pass",
			summary: wrong.length > 0 ? wrong.join("; ") : `${nproc} CPUs (${round(ratio)} times one's work), ${memory.mb} MB of memory and ${round(filled.written / 1e9)} GB of disk written and read back`,
			data: { nproc, cpuRatio: round(ratio, 2), memTotalMb: Math.round(memTotalKb / 1024), memory, disk: { sizeBytes: disk[0], freeBytes: disk[1], ...filled, writeMBps: rate(filled.written, filled.writeMs), readMBps: rate(filled.readBack, filled.readMs) } },
		};
	},
};
