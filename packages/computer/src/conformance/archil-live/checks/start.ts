// Check 2: how long a fork of a stopped template takes to answer a request from outside, with everything a new computer
// needs done on the way: up, its rule set to deny and read back, the app started, a port token made.
import { type LiveCheck, percentile, round, seconds, SMALL_BOX } from "../check.js";
import { APP_PORT, install, startApp, untilAnswers } from "../guest.js";
import type { Box } from "../lab.js";
import { DENY, wordsOf } from "../vendor.js";

const MEDIAN_MS = 90_000;
const P90_MS = 300_000;

interface Timed {
	/** ms from the fork's call; missing past the step that failed. */
	running?: number;
	denied?: number;
	started?: number;
	answered?: number;
	error?: string;
}

/** How many forks go at once: the template is stopped, so the cap is theirs. */
const wave = (o: { forks: number; maxRunning: number }) => Math.min(o.forks, o.maxRunning);

export const startCheck: LiveCheck = {
	id: "start",
	n: 2,
	title: "Start",
	mark: "30 forks of a stopped template answer from outside in 90 s at the median and 5 min at p90",
	plan: (o) => ({ makes: `a template, then ${o.forks} forks, ${wave(o)} at a time`, sandboxes: 1 + o.forks, peak: wave(o), size: SMALL_BOX, diskGb: 1, minutes: 3 + 2 * Math.ceil(o.forks / wave(o)), limitMinutes: 15 + 10 * Math.ceil(o.forks / wave(o)), counts: { now: o.forks, full: 30 } }),
	async run({ lab, options, log }) {
		const template = await lab.create("template", SMALL_BOX, { network: DENY });
		await install(template);
		await template.stop();

		const times: Timed[] = [];
		const one = async (n: number): Promise<void> => {
			const from = performance.now();
			const at = () => Math.round(performance.now() - from);
			const timed: Timed = {};
			times.push(timed);
			let box: Box | undefined;
			try {
				box = await lab.fork(template, "fork");
				timed.running = at();
				await box.deny();
				timed.denied = at();
				await startApp(box);
				const door = await box.open(APP_PORT);
				timed.started = at();
				await untilAnswers(lab, door);
				timed.answered = at();
				log(`fork ${n} answered after ${seconds(timed.answered)}`);
				await box.remove();
			} catch (error) {
				timed.error = wordsOf(error);
				log(`fork ${n} failed: ${timed.error}`);
				await box?.remove().catch(() => {});
			}
		};
		const size = wave(options);
		// A fork that would not go away keeps its slot, so a later wave may be smaller, and with no slot left the rest never
		// answer.
		for (let made = 0; made < options.forks && lab.room > 0; made = times.length) await Promise.all(Array.from({ length: Math.min(size, lab.room, options.forks - made) }, (_, i) => one(made + i + 1)));
		const untried = options.forks - times.length;
		for (let i = 0; i < untried; i++) times.push({ error: "not tried: forks that would not go away held every slot" });
		const answered = times.map((timed) => timed.answered ?? Infinity);
		const [median, p90] = [percentile(answered, 50), percentile(answered, 90)];
		const never = times.filter((timed) => timed.answered === undefined).length;
		return {
			status: median <= MEDIAN_MS && p90 <= P90_MS ? "pass" : "fail",
			summary: `median ${seconds(median)}, p90 ${seconds(p90)}${never > 0 ? `, ${never} never answered` : ""}${untried > 0 ? `, ${untried} of them not tried` : ""} (${options.forks} forks, ${size} at a time)`,
			data: { medianS: round(median / 1000), p90S: round(p90 / 1000), never, atOnce: size, times },
		};
	},
};
