// The live checks' own programs inside a sandbox (./guest/*.ts, built beside this file): put there through Archil's file
// API, run by the image's Node, and read by their one JSON line.
import { readFileSync } from "node:fs";
import type { Attempt, Tried } from "./guest/probe.js";
import type { Box, Door, ExecOptions, Lab } from "./lab.js";
import { ask, askJson } from "./outside.js";
import { cut, tail, wordsOf } from "./vendor.js";

/** Where the programs live in a sandbox, and the ports the app takes. */
export const GUEST_DIR = "/opt/agentrun-live";
export const APP_PORT = 4170;
export const LOCAL_PORT = 4171;
const PROGRAMS = ["made-up-app.js", "ws.js", "work.js", "probe.js", "boot.js"] as const;

export async function install(box: Box): Promise<void> {
	await box.put(`${GUEST_DIR}/package.json`, Buffer.from('{"type":"module"}\n'));
	for (const name of PROGRAMS) await box.put(`${GUEST_DIR}/${name}`, readFileSync(new URL(`./guest/${name}`, import.meta.url)));
	const { stdout } = await box.exec("node --version", { anyExit: true, safe: true });
	const major = Number(/^v(\d+)/.exec(stdout)?.[1]);
	if (!(major >= 24)) throw new Error(`the image needs Node 24 or newer; it says ${JSON.stringify(stdout.trim())}`);
}

/** Runs one of the programs and gives its result line; its progress lines go to the log. */
export async function program<T>(box: Box, args: string, log?: (line: string) => void, options: ExecOptions = {}): Promise<T> {
	let result: { result: T } | undefined;
	const ran = await box.exec(`cd ${GUEST_DIR} && node ${args}`, {
		...options,
		onLine: (line) => {
			if (!line.startsWith("{")) return;
			const said = JSON.parse(line) as { result: T } | { progress: string };
			if ("progress" in said) log?.(`${box.name}: ${said.progress}`);
			else result = said;
		},
	});
	if (result === undefined) throw new Error(`${args.split(" ").slice(0, 2).join(" ")} printed no result: ${tail(ran.stdout, 200)}${tail(ran.stderr, 200)}`);
	return result.result;
}

/** Every attempt from inside the box, at once. */
export const probe = (box: Box, attempts: Attempt[], ms: number): Promise<Tried[]> =>
	program<Tried[]>(box, "probe.js try", undefined, { input: Buffer.from(JSON.stringify({ attempts, ms })), timeoutMs: ms * 4 + 30_000 });

export interface Boot {
	bootId: string;
	uptime: number;
}
/** Which boot this is and how old it is, by the kernel. */
export async function bootOf(box: Box): Promise<Boot> {
	const { stdout } = await box.exec("cat /proc/sys/kernel/random/boot_id /proc/uptime", { safe: true });
	const [bootId = "", uptime = ""] = stdout.trim().split("\n");
	return { bootId, uptime: Number(uptime.split(" ")[0]) };
}

export interface Health {
	app: string;
	pid: number;
	secret: string;
	requests: number;
	late: number;
	ticks: number;
	gaps: { from: number; to: number }[];
}

/** Starts the app and lets go of it; nothing says yet that it is up. */
export const startApp = (box: Box, ballastMb = 0): Promise<void> =>
	box.launch(`cd ${GUEST_DIR} && exec node made-up-app.js --port ${APP_PORT} --local-port ${LOCAL_PORT} --ballast-mb ${ballastMb} > app.log 2>&1`);

/** How long one request may take before a new one is sent: one lost on the way must not count as a slow answer. */
const TRY_MS = 3_000;

/** An app's answer, how many requests it took to get it, and what became of the last one before. */
export interface Answered extends Health {
	asked: number;
	missed?: string;
}

/** Asks until the app answers from outside, and gives its answer. The last failure is told when the time is up. */
export async function untilAnswers(lab: Lab, door: Door, ms: number = lab.options.timing.answerMs): Promise<Answered> {
	const end = performance.now() + ms;
	let last = "";
	for (let asked = 1; ; asked++) {
		try {
			const { status, body } = await ask(door, "/health", { timeoutMs: TRY_MS });
			if (status === 200) {
				const health = JSON.parse(body.toString("utf8")) as Health;
				if (health.app === "agentrun-live") return { ...health, asked, ...(last === "" ? {} : { missed: last }) };
			}
			last = `${status} ${cut(body.toString("utf8"), 120)}`;
		} catch (error) {
			last = wordsOf(error);
		}
		if (performance.now() > end) throw new Error(`the app gave no answer from outside in ${Math.round(ms / 1000)} s; last: ${last}`);
		await lab.pause();
	}
}
export const health = (door: Door): Promise<Health> => askJson<Health>(door, "/health");
