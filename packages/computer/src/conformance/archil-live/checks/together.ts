// Check 9: does a sandbox slow down when others work beside it? Each one's time for the same CPU, memory and disk work,
// alone and then with all of them at once. Alone is measured on every sandbox, since each may be on a machine of its
// own, and twice: a part whose two times alone differ by more than the mark cannot tell a slowdown from noise.
import { type LiveCheck, type LiveOptions, round } from "../check.js";
import { GUEST_DIR, install, program } from "../guest.js";
import type { Box } from "../lab.js";
import { DENY } from "../vendor.js";

const MARK = 0.1;
const ROUNDS = 2;
/** The parts, and the work of each that takes about 20 s on eight CPUs. */
const PARTS = ["cpu", "memory", "disk"] as const;
type Part = (typeof PARTS)[number];
const UNITS: Record<Part, number> = { cpu: 16_000, memory: 500, disk: 48 };
type Times = Record<Part, number[]>;

const units = (part: Part, o: LiveOptions) => Math.max(1, Math.round(UNITS[part] * o.work));
const command = (part: Part, o: LiveOptions) => (part === "disk" ? `work.js disk-fixed --dir ${GUEST_DIR} --units ${units(part, o)}` : `work.js ${part}-fixed --workers ${o.cpus} --units ${units(part, o)}`);
const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;

export const togetherCheck: LiveCheck = {
	id: "together",
	n: 9,
	title: "Together",
	mark: "ten run the same CPU, disk and memory work at once, each within 10% of its time alone",
	plan: (o) => ({ makes: `${o.together} sandboxes of the full size, each working alone and then all at once`, sandboxes: o.together, peak: o.together, size: { cpus: o.cpus, memoryGb: o.memoryGb }, diskGb: 4, minutes: 5 + 3 * o.together, limitMinutes: 20 + 6 * o.together, counts: { now: o.together, full: 10 } }),
	async run({ lab, options, log }) {
		const boxes = await Promise.all(Array.from({ length: options.together }, () => lab.create("worker", { cpus: options.cpus, memoryGb: options.memoryGb }, { network: DENY })));
		await Promise.all(boxes.map(install));
		const once = async (box: Box, part: Part) => (await program<{ ms: number }>(box, command(part, options), undefined, { timeoutMs: 900_000 })).ms;
		const fresh = (): Times => ({ cpu: [], memory: [], disk: [] });
		const alone = new Map(boxes.map((box) => [box, fresh()]));
		const beside = new Map(boxes.map((box) => [box, fresh()]));
		// A round nobody counts: a fresh sandbox's first run also reads its programs from the disk.
		await Promise.all(boxes.map((box) => program(box, `work.js cpu-fixed --workers ${options.cpus} --units 100`)));
		for (const [n, box] of boxes.entries()) {
			for (let round = 0; round < ROUNDS; round++) for (const part of PARTS) (alone.get(box) as Times)[part].push(await once(box, part));
			log(`${box.name} alone: ${PARTS.map((part) => `${part} ${round(mean((alone.get(box) as Times)[part]) / 1000)} s`).join(", ")} (${n + 1} of ${boxes.length})`);
		}
		// Part by part, so that all of them are always at the same one.
		for (let round = 0; round < ROUNDS; round++) {
			for (const part of PARTS) {
				const times = await Promise.all(boxes.map((box) => once(box, part)));
				boxes.forEach((box, i) => (beside.get(box) as Times)[part].push(times[i] as number));
			}
		}
		const rows = boxes.flatMap((box) => PARTS.map((part) => {
			const [mine, ours] = [(alone.get(box) as Times)[part], (beside.get(box) as Times)[part]];
			const spread = Math.max(...mine) / Math.min(...mine) - 1;
			return { box: box.name, part, aloneMs: mine.map(Math.round), togetherMs: ours.map(Math.round), slower: round(mean(ours) / mean(mine) - 1, 3), spreadAlone: round(spread, 3) };
		}));
		const noisy = rows.filter((row) => row.spreadAlone > MARK);
		// Slower than the mark by more than the noise is a slowdown however noisy the machine is.
		const slow = rows.filter((row) => row.slower > MARK && row.slower > row.spreadAlone);
		const worst = Object.fromEntries(PARTS.map((part) => [part, Math.max(...rows.filter((row) => row.part === part).map((row) => row.slower))]));
		const percent = (share: number) => `${round(share * 100)}%`;
		const words = `slowest at once: ${PARTS.map((part) => `${part} ${percent(worst[part] as number)}`).join(", ")}`;
		return {
			status: slow.length > 0 ? "fail" : noisy.length > 0 ? "unproven" : "pass",
			summary: `${words}${slow.length > 0 ? `; over 10% in ${slow.length} of ${rows.length}` : ""}${noisy.length > 0 ? `; ${noisy.length} times alone differ by over 10% between rounds` : ""}`,
			data: { worst, rows },
		};
	},
};
