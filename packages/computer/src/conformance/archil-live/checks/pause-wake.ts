// Check 3: pause and wake, over and over, on one sandbox. Every cycle asks what a lost process or file could not answer:
// the app's secret and counter are only in its memory, and the cycle's own files were not synced before the pause.
import { type LiveCheck, percentile, seconds, SMALL_BOX } from "../check.js";
import { APP_PORT, bootOf, GUEST_DIR, health, install, program, startApp, untilAnswers } from "../guest.js";
import { askJson } from "../outside.js";
import { DENY, wordsOf } from "../vendor.js";

const AWAKE_MS = 10_000;
const BALLAST_MB = 512;

export const pauseWakeCheck: LiveCheck = {
	id: "pause-wake",
	n: 3,
	title: "Pause and wake",
	mark: "50 cycles lose no file and no process, awake within 10 s at p95",
	plan: (o) => ({ makes: `one sandbox, paused and woken ${o.cycles} times`, sandboxes: 1, peak: 1, size: SMALL_BOX, diskGb: 1, minutes: 3 + Math.ceil(o.cycles / 2), limitMinutes: 15 + 2 * o.cycles, counts: { now: o.cycles, full: 50 } }),
	async run({ lab, options, log }) {
		const box = await lab.create("cycles", SMALL_BOX, { network: DENY });
		await install(box);
		await startApp(box, BALLAST_MB);
		const door = await box.open(APP_PORT);
		const first = await untilAnswers(lab, door);
		const boot = await bootOf(box);
		const ballast = await askJson<{ sha256: string }>(door, "/ballast");
		const files: Record<string, string> = {};
		const lost: string[] = [];
		/** `asked` counts the requests until the app answered: over 1, the ones before were lost or too slow. */
		const cycles: { pauseMs: number; commandMs: number; appMs: number; awakeMs: number; asked: number; missed?: string }[] = [];

		let ticks = first.ticks;
		for (let n = 1; n <= options.cycles; n++) {
			Object.assign(files, await program<Record<string, string>>(box, `work.js files --dir ${GUEST_DIR}/files --cycle ${n}`));
			const pausing = performance.now();
			await box.pause();
			const pauseMs = Math.round(performance.now() - pausing);
			const waking = performance.now();
			await box.resume();
			// Both ways in at once: awake is when the later of them answers.
			const since = () => Math.round(performance.now() - waking);
			const answers = await Promise.all([box.exec("true", { safe: true }).then(since), untilAnswers(lab, door).then((answer) => [since(), answer] as const)]).catch((error: unknown) => wordsOf(error));
			if (typeof answers === "string") {
				lost.push(`cycle ${n}: no answer after the wake: ${answers}`);
				break;
			}
			const [commandMs, [appMs, now]] = answers;
			const awakeMs = Math.max(commandMs, appMs);
			cycles.push({ pauseMs, commandMs, appMs, awakeMs, asked: now.asked, ...(now.missed === undefined ? {} : { missed: now.missed }) });
			log(`cycle ${n}: paused in ${seconds(pauseMs)}, awake in ${seconds(awakeMs)}`);

			if (now.secret !== first.secret || now.pid !== first.pid) lost.push(`cycle ${n}: the app is another process`);
			if (now.ticks < ticks) lost.push(`cycle ${n}: the app's counter went back`);
			ticks = now.ticks;
			if ((await bootOf(box)).bootId !== boot.bootId) lost.push(`cycle ${n}: the machine booted again`);
			const sums = await program<Record<string, string>>(box, `work.js sums --dir ${GUEST_DIR}/files`, undefined, { safe: true });
			for (const [name, sum] of Object.entries(files)) if (sums[name] !== sum) lost.push(`cycle ${n}: file ${name} is ${sums[name] === undefined ? "gone" : "changed"}`);
			if (lost.length > 0) break;
		}
		if (lost.length === 0 && (await askJson<{ sha256: string }>(door, "/ballast")).sha256 !== ballast.sha256) lost.push(`the ${BALLAST_MB} MB the app held in memory changed`);
		const last = await health(door).catch(() => undefined);
		const awake = cycles.map((cycle) => cycle.awakeMs);
		const p95 = percentile(awake, 95);
		const again = cycles.filter(({ asked }) => asked > 1).length;
		const words = `awake in ${seconds(percentile(awake, 50))} at the median, ${seconds(p95)} at p95, over ${cycles.length} cycles${again > 0 ? `, in ${again} of them only a later request was answered` : ""}`;
		return {
			status: lost.length > 0 || p95 > AWAKE_MS ? "fail" : "pass",
			summary: lost.length > 0 ? `${lost.slice(0, 3).join("; ")}; ${words}` : `nothing lost; ${words}`,
			data: { lost, files: Object.keys(files).length, p95AwakeMs: p95, p95PauseMs: percentile(cycles.map((cycle) => cycle.pauseMs), 95), sleepsTheAppSaw: last?.gaps.length, cycles },
		};
	},
};
