import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

export const CUTOFF_WAIT_MS = 240_000;
export const ENDED_BEFORE_SIGTERM = "the nested run ended before SIGTERM";

async function observeReady({ ended, readNames, exists, stdout }) {
	const lines = createInterface({ input: stdout });
	try {
		const announced = (async () => {
			for await (const line of lines) {
				const name = /^\s*# teardown-ready: (\S+)$/.exec(line)?.[1];
				if (name !== undefined) return name;
			}
			return ended.then(() => null);
		})();
		const name = await Promise.race([announced, ended.then(() => null), sleep(CUTOFF_WAIT_MS, undefined, { ref: false })]);
		if (name === null) throw new Error(ENDED_BEFORE_SIGTERM);
		if (name === undefined) throw new Error("the nested run did not announce a live container within the cutoff bound");
		const names = readNames();
		if (!names.includes(name) || !exists(name)) throw new Error(`the nested run announced ${name}, but it is not a live container of this run`);
		return { seen: true, notYet: false, atCut: names };
	} finally {
		lines.close();
		stdout.resume();
	}
}

export async function observeCutoff({ ended, readNames, exists, early, logged, pause = sleep, stdout }) {
	if (stdout !== undefined) return observeReady({ ended, readNames, exists, stdout });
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
