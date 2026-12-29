// Check 9: does a sandbox slow down when others work beside it? Each one's time for the same work, alone and then with
// all of them at once. The build is what a sandbox is mostly used for: many short processes over small files. The CPU,
// memory and disk parts each lean on one thing, and memory streaming, copies between buffers larger than any cache from
// every CPU, is the worst that neighbours on one host can do to each other.
//
// A short piece of work says more about the moment than about the machine, so each part is made to take about 20 s by a
// first try on one sandbox, every part has three rounds, and medians are compared: one slow round decides nothing.
// Alone is measured on every sandbox, since each may be on a machine of its own, and one after the other though that is
// most of the check's time: which of them share a host is not known before, and two that do would spoil each other's.
import { type LiveCheck, type LiveOptions, percentile, round } from "../check.js";
import { GUEST_DIR, install, program } from "../guest.js";
import type { Box } from "../lab.js";
import { DENY } from "../vendor.js";

const MARK = 0.1;
const ROUNDS = 3;
/** How long one part should take in one round, at --work 1. */
const PART_MS = 20_000;
/** The parts: the program's name for each (../guest/work.ts), and the work of its first try, a few seconds on eight CPUs. */
const PARTS = {
	build: { work: "build", first: 1_000 },
	cpu: { work: "cpu", first: 3_200 },
	"memory streaming": { work: "memory", first: 500 },
	disk: { work: "disk", first: 10 },
} as const;
type Part = keyof typeof PARTS;
const NAMES = Object.keys(PARTS) as Part[];
type Times = Record<Part, number[]>;
const times = (): Times => ({ build: [], cpu: [], "memory streaming": [], disk: [] });

const command = (part: Part, units: number, o: LiveOptions) => `work.js ${PARTS[part].work}-fixed --dir ${GUEST_DIR} --workers ${o.cpus} --units ${units}`;
const median = (values: number[]) => percentile(values, 50);
/** How far a round is from the median, at the median of the rounds: the share of it that is noise. */
const noiseOf = (values: number[]) => median(values.map((value) => Math.abs(value - median(values)))) / median(values);
/** Minutes of work: every sandbox alone, one after the other, then all of them at once. */
const working = (o: LiveOptions) => Math.ceil(((o.together + 1) * ROUNDS * NAMES.length * PART_MS * o.work) / 60_000);

/** Two values this close are taken for the same: further apart than a quiet machine's rounds are. */
const ALIKE = 1.12;
export interface Group {
	/** The sandboxes' numbers, the last part of their names. */
	boxes: number[];
	from: number;
	to: number;
}
/** Sandboxes in groups of like values: sorted, and parted wherever the next value is over ALIKE times the one before. */
export function alike(values: readonly { box: number; value: number }[]): Group[] {
	const groups: Group[] = [];
	for (const { box, value } of [...values].sort((a, b) => a.value - b.value)) {
		const last = groups.at(-1);
		if (last === undefined || value > last.to * ALIKE) groups.push({ boxes: [box], from: value, to: value });
		else {
			last.boxes.push(box);
			last.to = value;
		}
	}
	for (const { boxes } of groups) boxes.sort((a, b) => a - b);
	return groups;
}
const percent = (share: number) => `${round(share * 100)}%`;
const range = (from: string, to: string) => (from === to ? from : `${from} to ${to}`);

export const togetherCheck: LiveCheck = {
	id: "together",
	n: 9,
	title: "Together",
	mark: "ten run the same build, CPU, memory and disk work at once, each within 10% of its time alone",
	plan: (o) => ({ makes: `${o.together} sandboxes of the full size, each working alone and then all at once`, sandboxes: o.together, peak: o.together, size: { cpus: o.cpus, memoryGb: o.memoryGb }, diskGb: 4, minutes: 3 + working(o), limitMinutes: 20 + 2 * working(o), counts: { now: o.together, full: 10 } }),
	async run({ lab, options, log }) {
		const boxes = await Promise.all(Array.from({ length: options.together }, () => lab.create("worker", { cpus: options.cpus, memoryGb: options.memoryGb }, { network: DENY })));
		await Promise.all(boxes.map(install));
		const partMs = PART_MS * options.work;
		const once = async (box: Box, part: Part, units: number) => (await program<{ ms: number }>(box, command(part, units, options), undefined, { timeoutMs: 300_000 + 10 * partMs })).ms;
		// A round nobody counts: a fresh sandbox's first run also reads its programs from the disk.
		await Promise.all(boxes.map(async (box) => {
			await once(box, "cpu", 100);
			await once(box, "build", 10);
		}));
		// The same amounts for all of them, or their times could not be told together.
		const units = {} as Record<Part, number>;
		for (const part of NAMES) units[part] = Math.max(1, Math.round((PARTS[part].first * partMs) / (await once(boxes[0] as Box, part, PARTS[part].first))));
		log(`work for about ${round(partMs / 1000)} s a part: ${NAMES.map((part) => `${part} ${units[part]}`).join(", ")}`);

		const alone = new Map(boxes.map((box) => [box, times()]));
		const beside = new Map(boxes.map((box) => [box, times()]));
		for (const [n, box] of boxes.entries()) {
			for (let round = 0; round < ROUNDS; round++) for (const part of NAMES) (alone.get(box) as Times)[part].push(await once(box, part, units[part]));
			log(`${box.name} alone: ${NAMES.map((part) => `${part} ${round(median((alone.get(box) as Times)[part]) / 1000)} s`).join(", ")} (${n + 1} of ${boxes.length})`);
		}
		// Part by part, so that all of them are always at the same one.
		for (let n = 1; n <= ROUNDS; n++) {
			for (const part of NAMES) {
				const took = await Promise.all(boxes.map((box) => once(box, part, units[part])));
				boxes.forEach((box, i) => (beside.get(box) as Times)[part].push(took[i] as number));
			}
			log(`all at once: round ${n} of ${ROUNDS}`);
		}
		const rows = boxes.flatMap((box) => NAMES.map((part) => {
			const [mine, ours] = [(alone.get(box) as Times)[part], (beside.get(box) as Times)[part]];
			return { box: Number(box.name.split("-").at(-1)), part, aloneMs: mine.map(Math.round), togetherMs: ours.map(Math.round), slower: round(median(ours) / median(mine) - 1, 3), noiseAlone: round(noiseOf(mine), 3), spreadAlone: round(Math.max(...mine) / Math.min(...mine) - 1, 3) };
		}));
		const noisy = rows.filter((row) => row.noiseAlone > MARK);
		// Slower than the mark by more than the noise is a slowdown however noisy the machine is.
		const slow = rows.filter((row) => row.slower > MARK && row.slower > row.noiseAlone);
		const of = (part: Part) => rows.filter((row) => row.part === part);
		const worst = Object.fromEntries(NAMES.map((part) => [part, Math.max(...of(part).map((row) => row.slower))])) as Record<Part, number>;
		// Neighbours on one host slow down by the same share, so like shares hint at who shares one. It is a hint, no proof.
		const slowedAlike = Object.fromEntries(NAMES.map((part) => [part, alike(slow.filter((row) => row.part === part).map(({ box, slower }) => ({ box, value: 1 + slower })))])) as Record<Part, Group[]>;
		const speeds = alike(of("cpu").map(({ box, aloneMs }) => ({ box, value: median(aloneMs) })));
		const most = NAMES.reduce((a, b) => (worst[b] > worst[a] ? b : a));
		const summary = [
			`slowest at once, by medians of ${ROUNDS} rounds: ${NAMES.map((part) => `${part} ${percent(worst[part])}`).join(", ")}`,
			...(slow.length > 0 ? [`over 10% in ${slow.length} of ${rows.length}`] : []),
			...(slowedAlike[most].length > 0 ? [`${most} slowed down ${slowedAlike[most].map(({ boxes: some, from, to }) => `${some.length > 1 ? "alike" : "by itself"} on ${some.join(", ")} (by ${range(percent(from - 1), percent(to - 1))})`).join(", ")}`] : []),
			`${speeds.length} machine ${speeds.length === 1 ? "speed" : "speeds"}, by the CPU part alone: ${speeds.map(({ boxes: some, from, to }) => `${range(`${round(from / 1000)}`, `${round(to / 1000)}`)} s on ${some.join(", ")}`).join("; ")}`,
			...(noisy.length > 0 ? [`${noisy.length} of ${rows.length} times alone vary by over 10% from round to round`] : []),
		].join("; ");
		return {
			status: slow.length > 0 ? "fail" : noisy.length > 0 ? "unproven" : "pass",
			summary,
			data: { worst, slowedAlike, speeds, partMs, units, rounds: ROUNDS, rows },
		};
	},
};
