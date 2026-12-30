// A browser that reaches only the hosts it is given, in a sandbox of its own (the image of browser/Dockerfile): the
// command its maker runs there, as root, once.
//
//	/usr/local/sbin/agentrun-browser start < settings.json        (config.ts: the hosts, the relay's secret, the deadline, the window)
//
// It says one line, `{"ready": true, "port": <the relay's>}` once Chrome's DevTools answer, exit 0, or `{"failed"}` with
// why, exit 1. What it started runs on: a supervisor, which is root and opens no socket, and two children, each a user of
// its own with no capability, no privilege to gain and an environment that is written here:
//   - the gate (gate.ts), which holds the browser's only way out and its only way in, and the secret;
//   - Chrome, with its own sandbox on, behind the fence of chrome.ts, its DevTools on loopback.
// The settings go from pipe to pipe, never to a file, an argument or an environment. The supervisor ends both, the gate
// first, at the deadline, on SIGTERM, or when either ends, and then every process of the browser's user.
//
// A sandbox takes one browser in its life: what a hostile page left behind is never given to another. So the directory
// is made once, and a second start finds it and is refused. The sandbox itself is its maker's to delete.
//
// What this does not hold: a page that breaks out of Chrome is a program of the browser's user in the sandbox. It can
// reach Chrome's DevTools, and the network without this proxy. The rule the sandbox's vendor enforces outside it is what
// holds there, so a maker sets the same list in both.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { chmodSync, chownSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { CHROME_FLAGS, chromeFence, killTree, NO_SANDBOX } from "../chrome.js";
import { isCommand } from "../entry.js";
import { configOf, type ListedBrowserConfig } from "./config.js";
import type { GateLine } from "./gate.js";

/** The port the relay listens on, for the sandbox's vendor to publish. */
export const RELAY_PORT = 8722;
/** The image's two users (browser/install.sh). */
export const GATE_UID = 2520;
export const PAGE_UID = 2521;
/** How long Chrome has to answer: a first start reads the whole program from a disk nothing has read before. */
const READY_MS = 45_000;
const SETTINGS_BYTES = 256 * 1024;

export type StartLine = { ready: true; port: number } | { failed: string };

/** Where a supervisor works: the image's own places, or a test's. With no `uids`, both children run as this user. */
export interface Place {
	dir: string;
	chrome: string;
	relay: { host: string; port: number };
	devtoolsPort: number;
	uids?: { gate: number; page: number };
	readyMs?: number;
}
const IMAGE: Place = {
	dir: "/var/lib/agentrun-browser",
	// Chromium itself, not Debian's script in front of it, which adds switches of its own.
	chrome: "/usr/lib/chromium/chromium",
	relay: { host: "0.0.0.0", port: RELAY_PORT },
	devtoolsPort: 9222,
	uids: { gate: GATE_UID, page: PAGE_UID },
};

/** `argv` as `uid`, with no group but its own, no capability and none to gain, a setuid program's included. */
const as = (uid: number | undefined, argv: string[]): [string, string[]] =>
	uid === undefined
		? [argv[0] as string, argv.slice(1)]
		: ["/usr/bin/setpriv", [`--reuid=${uid}`, `--regid=${uid}`, "--clear-groups", "--no-new-privs", "--inh-caps=-all", "--bounding-set=-all", "--", ...argv]];

const PATH = "/usr/bin:/bin";
/** Once `child` has ended: at once for one that never started, which says no exit. */
const exited = (child: ChildProcess) => (child.pid === undefined || child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise<void>((done) => child.once("exit", () => done())));

/**
 * Runs one browser until it ends, and answers whether it was ever ready. `out` hears one line. `stop` ends it, as its
 * deadline, the gate's end and Chrome's do.
 */
export async function supervise(config: ListedBrowserConfig, place: Place, out: (line: StartLine) => void, stop?: AbortSignal): Promise<boolean> {
	const { dir, uids } = place;
	const own = { gate: join(dir, "gate"), page: join(dir, "page") };
	try {
		mkdirSync(dir, { mode: 0o755 });
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		out({ failed: code === "EEXIST" ? `a browser was started here before (${dir} is there): a sandbox takes one browser in its life` : `${dir} could not be made (${code})` });
		return false;
	}
	// Each child finds its own directory through this one, whatever this process's umask.
	chmodSync(dir, 0o755);
	for (const who of ["gate", "page"] as const) {
		mkdirSync(own[who], { mode: 0o700 });
		if (uids) chownSync(own[who], uids[who], uids[who]);
		chmodSync(own[who], 0o700);
	}

	let over: (why: string) => void = () => undefined;
	const ended = new Promise<string>((done) => (over = done));
	const timer = setTimeout(over, Math.max(0, Date.parse(config.deadline) - Date.now()), "its deadline came");
	stop?.addEventListener("abort", () => over("it was stopped"), { once: true });
	if (stop?.aborted) over("it was stopped");

	const [gateFile, gateArgs] = as(uids?.gate, [process.execPath, fileURLToPath(new URL("./gate.js", import.meta.url)), own.gate, place.relay.host, String(place.relay.port), String(place.devtoolsPort)]);
	const gate = spawn(gateFile, gateArgs, { stdio: ["pipe", "pipe", "ignore"], env: { PATH }, cwd: "/" });
	let chrome: ChildProcess | undefined;
	let ready = false;
	let said = "";
	try {
		gate.once("error", (error) => over(`its gate could not be started (${error.message})`));
		gate.once("exit", (code, signal) => over(`its gate ended (${signal ?? code})`));
		// The gate's stdin stays open for its whole life: it ends when this process does.
		gate.stdin?.on("error", () => undefined);
		gate.stdin?.write(`${JSON.stringify({ only: config.only, secret: config.secret, window: config.window })}\n`);
		const lines = createInterface({ input: gate.stdout as NodeJS.ReadableStream })[Symbol.asyncIterator]();
		const line = async (): Promise<GateLine | { over: string }> =>
			Promise.race([
				lines.next().then(async ({ value }) => (value === undefined ? { over: await ended } : (JSON.parse(value as string) as GateLine))),
				ended.then((why) => ({ over: why })),
			]);

		const listening = await line();
		if (!("proxy" in listening)) {
			out({ failed: "failed" in listening ? listening.failed : "over" in listening ? listening.over : "its gate said something else first" });
			return false;
		}
		const [file, args] = as(uids?.page, [
			place.chrome,
			...CHROME_FLAGS,
			"--headless=new",
			`--window-size=${config.window.width},${config.window.height}`,
			...chromeFence(listening.proxy),
			`--user-data-dir=${join(own.page, "profile")}`,
			`--remote-debugging-port=${place.devtoolsPort}`,
			"--remote-debugging-address=127.0.0.1", // key-gate: loopback-rule the sandbox's Chrome listens on its loopback alone
			"about:blank",
		]);
		chrome = spawn(file, args, { stdio: ["ignore", "ignore", "pipe"], env: { PATH, HOME: own.page, TMPDIR: own.page, LANG: "C.UTF-8" }, cwd: own.page, detached: true });
		chrome.once("error", (error) => over(`Chrome could not be started (${error.message})`));
		chrome.once("exit", (code, signal) => over(`Chrome ended (${signal ?? code})`));
		// Read to its end, so Chrome never waits on a full pipe, and kept only until it answers.
		chrome.stderr?.on("data", (chunk: Buffer) => void (said = ready ? "" : (said + chunk.toString("latin1")).slice(-2_000)));
		const late = setTimeout(over, place.readyMs ?? READY_MS, "Chrome's DevTools did not answer in time");
		const answered = await line();
		clearTimeout(late);
		if (!("ready" in answered)) {
			const why = "failed" in answered ? answered.failed : "over" in answered ? answered.over : "its gate said something else than ready";
			const words = said.replace(/[^\x20-\x7e\n]/g, "").trim();
			out({ failed: `${/No usable sandbox/i.test(words) ? NO_SANDBOX : why}${words ? `; Chrome said:\n${words}` : ""}` });
			return false;
		}
		ready = true;
		out({ ready: true, port: listening.relay });
		await ended;
		return true;
	} finally {
		clearTimeout(timer);
		// The gate first: from here the browser has no way out and nobody has a way in.
		gate.kill("SIGKILL");
		await exited(gate);
		if (chrome?.pid !== undefined) {
			killTree(chrome.pid);
			if (uids) endUser(uids.page);
			await exited(chrome);
		}
	}
}

/** Ends every process of `uid`, one that left Chrome's group too: SIGKILL, as that user, to all it may signal. Once is
 *  enough: the kernel signals them all under one lock, and a fork under way then fails. */
function endUser(uid: number): void {
	const [file, args] = as(uid, ["/bin/sh", "-c", "kill -KILL -1"]);
	spawnSync(file, args, { stdio: "ignore", env: { PATH }, timeout: 10_000 });
}

const print = (line: StartLine | string) => {
	try {
		process.stdout.write(`${typeof line === "string" ? line : JSON.stringify(line)}\n`);
	} catch {
		// Its reader has gone.
	}
};

/** All of stdin, up to what settings can be. */
async function readSettings(): Promise<string> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of process.stdin) {
		size += (chunk as Buffer).length;
		if (size > SETTINGS_BYTES) throw new Error(`its settings are over ${SETTINGS_BYTES / 1024} KiB`);
		chunks.push(chunk as Buffer);
	}
	return Buffer.concat(chunks).toString("utf8");
}

/** `start`: checks the settings, starts the supervisor in a session of its own, passes them on, and says its one line. */
async function start(): Promise<number> {
	const failed = (why: string) => {
		print({ failed: why });
		return 1;
	};
	if (process.getuid?.() !== 0) return failed("start it as root: it runs the browser and its gate as two users of their own");
	let text: string;
	try {
		text = await readSettings();
		configOf(text);
	} catch (error) {
		return failed((error as Error).message);
	}
	const supervisor = spawn(process.execPath, [fileURLToPath(import.meta.url), "supervise"], { stdio: ["pipe", "pipe", "ignore"], detached: true, env: { PATH }, cwd: "/" });
	supervisor.stdin?.on("error", () => undefined);
	supervisor.stdin?.end(text);
	const first = createInterface({ input: supervisor.stdout as NodeJS.ReadableStream })[Symbol.asyncIterator]().next();
	const { value } = await first;
	if (value === undefined) return failed("its supervisor ended and did not say why");
	print(value as string);
	return "ready" in (JSON.parse(value as string) as StartLine) ? 0 : 1;
}

if (isCommand(import.meta)) {
	process.stdout.on("error", () => undefined);
	const command = process.argv.slice(2).join(" ");
	if (command === "start") process.exit(await start());
	if (command === "supervise") {
		const stop = new AbortController();
		for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => stop.abort());
		process.exit((await supervise(configOf(await readSettings()), IMAGE, print, stop.signal)) ? 0 : 1);
	}
	process.stderr.write("usage: agentrun-browser start < settings.json\n");
	process.exit(2);
}
