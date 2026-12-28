// Check 5: a denied sandbox is still ours to work: commands, their input and output, small files and a large transfer
// each way, every byte compared by its sum.
import { createHash, randomBytes, randomFillSync } from "node:crypto";
import { type LiveCheck, round, SMALL_BOX } from "../check.js";
import { GUEST_DIR } from "../guest.js";
import { DENY, deniesAll } from "../vendor.js";

const sum = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

export const controlCheck: LiveCheck = {
	id: "control",
	n: 5,
	title: "Control with no network",
	mark: "commands, files and 100 MB each way work through Archil's API, with checksums",
	plan: (o) => ({ makes: "one denied sandbox", sandboxes: 1, peak: 1, size: SMALL_BOX, diskGb: 1, minutes: 3 + Math.ceil(o.transferMb / 50), limitMinutes: 20 }),
	async run({ lab, options, log }) {
		const box = await lab.create("denied", SMALL_BOX, { network: DENY });
		const wrong: string[] = [];
		const same = (what: string, got: unknown, want: unknown) => {
			if (got !== want) wrong.push(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`.slice(0, 200));
		};
		if (!deniesAll(await box.network())) wrong.push("the rule does not read \"deny\"");

		const odd = "a 'quoted' \"word\", $HOME, `date`, é 漢 \\ and\na second line";
		const said = await box.exec('printf %s "$WORDS"; printf %s "to stderr" >&2; exit 7', { env: { WORDS: odd }, anyExit: true });
		same("stdout", said.stdout, odd);
		same("stderr", said.stderr, "to stderr");
		same("the exit code", said.exitCode, 7);
		const typed = randomBytes(256 * 1024);
		same("stdin", (await box.exec("sha256sum | cut -c1-64", { input: typed })).stdout.trim(), sum(typed));

		const script = Buffer.from("#!/bin/sh\necho ran\n");
		await box.put(`${GUEST_DIR}/new folder/run.sh`, script, 0o755);
		same("an uploaded program", (await box.exec(`"${GUEST_DIR}/new folder/run.sh"`, { anyExit: true })).stdout, "ran\n");
		same("a small file read back", sum(await box.get(`${GUEST_DIR}/new folder/run.sh`)), sum(script));

		const bytes = Math.round(options.transferMb * 1_000_000);
		const large = randomFillSync(Buffer.alloc(bytes));
		const [upFrom, path] = [performance.now(), `${GUEST_DIR}/large`];
		await box.put(path, large);
		const upMs = performance.now() - upFrom;
		same(`${options.transferMb} MB in`, (await box.exec(`sha256sum ${path} | cut -c1-64`)).stdout.trim(), sum(large));
		log(`${options.transferMb} MB in, ${round(options.transferMb / (upMs / 1000))} MB/s`);
		// Other bytes on the way out, made inside, so an answer from anything that kept the upload would show.
		const inside = (await box.exec(`head -c ${bytes} /dev/urandom > ${path} && sha256sum ${path} | cut -c1-64`)).stdout.trim();
		const downFrom = performance.now();
		const back = await box.get(path);
		const downMs = performance.now() - downFrom;
		same(`${options.transferMb} MB out`, sum(back), inside);
		log(`${options.transferMb} MB out, ${round(options.transferMb / (downMs / 1000))} MB/s`);
		return {
			status: wrong.length > 0 ? "fail" : "pass",
			summary: wrong.length > 0 ? wrong.join("; ") : `commands, stdin and files are right, and ${options.transferMb} MB each way came through whole`,
			data: { wrong, transferMb: options.transferMb, inMs: Math.round(upMs), outMs: Math.round(downMs) },
		};
	},
};
