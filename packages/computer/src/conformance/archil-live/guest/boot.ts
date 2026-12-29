// The program the live checks set to start at boot: `node boot.js <how> <directory> [stay]`. It writes a file of its
// own there, a line of JSON at a time: first that it ran, how it was started, on which boot and how old the machine was,
// then what came of each try to reach the internet. By itself it tries once. With `stay` it is a service: it starts a
// new try every 200 ms, whether or not the last one has ended, until one gets out, and then stays up doing nothing.
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type Attempt, attempt } from "./probe.js";

export interface Started {
	how: string;
	bootId: string;
	/** The machine's age then, in seconds, by the kernel. */
	uptime: number;
}
export interface Try {
	id: string;
	/** The machine's age when it was started, in seconds. */
	at: number;
	outcome: string;
	detail: string;
}

/** Two ways out that need no name first: one that must open a connection, and one that sends a single packet. */
const WAYS: Attempt[] = [
	{ id: "http", kind: "tcp", host: "1.1.1.1", port: 80, send: "GET / HTTP/1.0\r\nHost: 1.1.1.1\r\n\r\n", expect: "server: *cloudflare" },
	{ id: "dns", kind: "dns-udp", host: "1.1.1.1", port: 53, name: "one.one.one.one", address: "1.1.1.1" },
];

export interface Trying {
	ways: Attempt[];
	everyMs: number;
	/** How long one try waits for its answer. */
	waitMs: number;
	/** The last round starts before this has passed; 0 makes one round. */
	forMs: number;
	age(): number;
	write(line: Try): void;
}

/** Tries every way again and again until one is answered or the time is up, and writes each try down as it ends. */
export async function keepTrying({ ways, everyMs, waitMs, forMs, age, write }: Trying): Promise<void> {
	const end = performance.now() + forMs;
	const going = new Set<Promise<void>>();
	let out = false;
	do {
		const at = age();
		for (const way of ways) {
			const one = attempt(way, waitMs).then(({ id, outcome, detail }) => {
				out ||= outcome === "answered";
				write({ id, at, outcome, detail });
				going.delete(one);
			});
			going.add(one);
		}
		await sleep(everyMs);
	} while (!out && performance.now() < end);
	await Promise.all(going);
}

if ((import.meta as { main?: boolean }).main) {
	const [how = "?", dir = ".", stay] = process.argv.slice(2);
	const age = () => Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]);
	const started: Started = { how, bootId: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(), uptime: age() };
	mkdirSync(dir, { recursive: true });
	const path = join(dir, `${how}-${randomBytes(4).toString("hex")}.jsonl`);
	const write = (line: Started | Try) => appendFileSync(path, `${JSON.stringify(line)}\n`);
	write(started);
	await keepTrying({ ways: WAYS, everyMs: 200, waitMs: 5_000, forMs: stay === undefined ? 0 : Infinity, age, write });
	// Archil starts a service that ends again: this one has said all it has to.
	if (stay !== undefined) setInterval(() => {}, 3_600_000);
}
