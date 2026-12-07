import { setTimeout as sleep } from "node:timers/promises";

export const CUTOFF_WAIT_MS = 240_000;

export async function observeCutoff({ ended, readNames, exists, early, logged, pause = sleep }) {
	let finished = false;
	ended.then(() => {
		finished = true;
	});
	const bound = Date.now() + CUTOFF_WAIT_MS;
	while (!finished && Date.now() < bound) {
		const names = readNames();
		// Early: cut off when a name is logged, before the slowed docker run creates its container.
		if (early ? names.length > 0 : names.length >= logged && names.some(exists)) {
			return { seen: true, notYet: !names.some(exists), atCut: names };
		}
		await pause(200);
	}
	return { seen: false, notYet: false, atCut: [] };
}
