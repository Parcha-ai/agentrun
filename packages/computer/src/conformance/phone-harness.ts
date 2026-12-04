// The phone harness for the conformance CLI and the live harness (`--provider phone-harness`): the provider as create()
// builds it from the settings this module reads (COMPUTER_PHONE_HARNESS_*), with its ledger in a JSON file so a sweep in
// another process sees the run's phones, and its drifted twin, which expects phoned to report another version. A phone is
// rented by the minute, so nothing is built without AGENTRUN_COMPUTER_LIVE_PHONE_HARNESS=1, and a run's phones live at
// most 10 min. With COMPUTER_PHONE_HARNESS_PLATFORM=ios the run is on the account's cloud iPhone (parked: this suite is
// the only way it is built), named by COMPUTER_PHONE_HARNESS_DEVICE when the account holds several; it is the owner's
// own phone, never wiped.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { IOS_IMAGE, PHONE_IMAGE } from "../descriptors/phone-harness.js";
import { type AdbTransport, adbCli, create, type PhoneHarnessProvider, type PhoneLedger, type PhoneLedgerEntry, type PhoneProviderOptions } from "../phone-harness.js";
import { type Env, requireLive, setOptions } from "./module-kit.js";

export const PHONE_ENV = {
	/** The phone harness API key: this module's own name, never the bare PHONE_HARNESS_API_KEY. */
	key: "COMPUTER_PHONE_HARNESS_API_KEY",
	/** android (the default), or ios: the account's cloud iPhone. */
	platform: "COMPUTER_PHONE_HARNESS_PLATFORM",
	/** Which of the account's iPhones (its id in GET /me → available), with platform ios. */
	device: "COMPUTER_PHONE_HARNESS_DEVICE",
	/** The adb CLI's path; default adb on PATH. */
	adb: "COMPUTER_PHONE_HARNESS_ADB",
	/** The ledger's JSON file; default agentrun-phone-ledger.json in the temp dir. */
	ledger: "COMPUTER_PHONE_HARNESS_LEDGER",
	/** 1 to rent phones at all: each one is billed by the minute. */
	live: "AGENTRUN_COMPUTER_LIVE_PHONE_HARNESS",
} as const;

export const ENV = PHONE_ENV;

/** A conformance run's phones live at most this long. */
const RUN_MAX_LIFETIME_MS = 10 * 60_000;

export interface PhoneSettings {
	apiKey?: string;
	platform?: "android" | "ios";
	deviceId?: string;
	adb?: string;
	ledgerPath?: string;
}

/** The provider's settings this module reads from env, each only when its name is set. */
export function settingsFromEnv(env: Env = process.env): PhoneSettings {
	return setOptions(env, { apiKey: PHONE_ENV.key, platform: PHONE_ENV.platform, deviceId: PHONE_ENV.device, adb: PHONE_ENV.adb, ledgerPath: PHONE_ENV.ledger }) as PhoneSettings;
}

/** How long a writer waits for a live writer's lock on the ledger. A write holds it for well under a millisecond. */
const LOCK_WAIT_MS = 10_000;

/** Whether the process pid is alive on this host: signal 0 tests it and sends nothing. */
function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM: it lives, under another user.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** A lock file's words, `<pid> <token>`, or undefined when it is gone. */
function lockWords(lockPath: string): string | undefined {
	try {
		return readFileSync(lockPath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

/** Whether a lock's words name a holder that is gone: a pid no process holds, or no pid at all (a file left torn). */
const leftByTheDead = (words: string) => {
	const pid = Number(words.split(" ")[0]);
	return !(Number.isSafeInteger(pid) && pid > 0) || !alive(pid);
};

/**
 * Takes a file lock at lockPath, made whole with its holder's words (`<pid> <token>`): it is written to a file of its
 * own, then hard-linked into place, which fails when the lock exists, so no reader ever sees it empty. Answers whether
 * it was taken.
 */
function take(lockPath: string, words: string): boolean {
	const temp = `${lockPath}.${randomBytes(6).toString("hex")}`;
	writeFileSync(temp, words, { mode: 0o600 });
	try {
		linkSync(temp, lockPath);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		return false;
	} finally {
		unlinkSync(temp);
	}
}

/**
 * Removes the lock at lockPath if it still holds `dead`, the words of a holder found gone. Breakers take turns by a
 * second lock (<lock>.break, also naming its holder), and the lock is read again under it. So a lock is broken once:
 * a waiter that judged the same dead lock never removes the lock another has taken since.
 *
 * Answers whether it moved things on: it broke the lock (or found it gone), or removed a breaker that had died. False
 * when another breaker, alive, holds <lock>.break: the caller waits for it, under its deadline, as for any live holder.
 */
function breakDead(lockPath: string, dead: string, words: string): boolean {
	const breaker = `${lockPath}.break`;
	if (!take(breaker, words)) {
		// Another waiter is breaking it. A breaker that died midway leaves its own lock, named by it: that one goes too.
		// Two waiters may both find it dead and both remove it: the second finds it gone, and goes on.
		const other = lockWords(breaker);
		if (other === undefined) return true;
		if (leftByTheDead(other) && lockWords(breaker) === other) {
			removeIfThere(breaker);
			return true;
		}
		return false;
	}
	try {
		if (lockWords(lockPath) === dead) removeIfThere(lockPath);
	} finally {
		removeIfThere(breaker);
	}
	return true;
}

/** Removes the file at path. One another waiter removed first is gone already, as asked: that is no failure. */
function removeIfThere(path: string): void {
	try {
		unlinkSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

/**
 * A ledger in a JSON file (mode 0600), read whole on each call and written whole by rename, so a reader never sees half
 * a file. Writes (put, remove) are one at a time across processes: in this process through one queue, and between
 * processes by a lock file beside the ledger (<path>.lock), so a write never drops another's entry.
 *
 * The lock names its holder (`<pid> <token>`), and is judged by that holder, not by its age. A live writer's lock is
 * never taken, however old: a write waits for it, up to waitMs (10 s by default) for one holder that never lets go,
 * then fails in words. A lock that keeps passing between live writers is progress, and is waited for. A lock whose
 * holder is gone (it crashed mid-write) is broken at once, by one waiter.
 */
export function fileLedger(path: string, { waitMs = LOCK_WAIT_MS }: { waitMs?: number } = {}): PhoneLedger {
	const lockPath = `${path}.lock`;
	let queue: Promise<unknown> = Promise.resolve();
	/** fn under the lock, after every earlier write of this process. */
	const locked = <T>(fn: () => T): Promise<T> => {
		const turn = queue.then(async () => {
			mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
			const words = `${process.pid} ${randomBytes(8).toString("hex")}\n`;
			// waitMs bounds one holder that never lets go, not other writers' progress. A lock that passes from writer to
			// writer (its words change) is progress: the wait starts again. Under load, writers that each hold it briefly can
			// together keep it longer than waitMs, and that is no stuck writer (CI, run 42672928685).
			let seen: string | undefined;
			let until = Date.now() + waitMs;
			for (let wait = 2; !take(lockPath, words); wait = Math.min(wait * 2, 50)) {
				const held = lockWords(lockPath);
				if (held === undefined) continue;
				if (held !== seen) {
					seen = held;
					until = Date.now() + waitMs;
				}
				// A dead holder's lock is broken at once; a live breaker at work on it is waited for, like a live holder.
				if (leftByTheDead(held) && breakDead(lockPath, held, words)) continue;
				if (Date.now() >= until) throw new Error(`the phone ledger ${path} stayed locked by another writer for ${waitMs / 1000} s, which held it all that time (${lockPath})`);
				await new Promise((resolve) => setTimeout(resolve, wait));
			}
			try {
				return fn();
			} finally {
				// Only its own lock: never one a breaker let another take.
				if (lockWords(lockPath) === words) removeIfThere(lockPath);
			}
		});
		queue = turn.catch(() => undefined);
		return turn;
	};
	const read = (): Record<string, PhoneLedgerEntry> => {
		try {
			const parsed = JSON.parse(readFileSync(path, "utf8"));
			return typeof parsed === "object" && parsed !== null ? parsed : {};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
			throw new Error(`the phone ledger ${path} is unreadable: ${(error as Error).message}`);
		}
	};
	const write = (entries: Record<string, PhoneLedgerEntry>) => {
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		const temp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
		writeFileSync(temp, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 });
		renameSync(temp, path);
	};
	return {
		put: (entry) => locked(() => write({ ...read(), [entry.id]: entry })),
		// Under the file's lock: the read and the write are one step to every other writer.
		claim: (entry) =>
			locked(() => {
				const entries = read();
				if (entry.id in entries) return false;
				write({ ...entries, [entry.id]: entry });
				return true;
			}),
		get: (id) => read()[id],
		list: () => Object.values(read()),
		remove: (id) =>
			locked(() => {
				const entries = read();
				if (!(id in entries)) return;
				delete entries[id];
				write(entries);
			}),
	};
}

/** The ui fixture as an Android app (npm run build:ui-fixture), beside the compiled modules: a run installs it on its phones. */
export const UI_FIXTURE_APK = fileURLToPath(new URL("../ui-fixture.apk", import.meta.url));

export interface PhoneModuleOptions extends Pick<PhoneProviderOptions, "fetch" | "now" | "sleep" | "baseUrl" | "phoned"> {
	env?: Env;
	/** The adb runner; default the CLI the settings name. */
	adb?: AdbTransport | string;
	/** The ui fixture's APK; default UI_FIXTURE_APK. Installed on each phone when it is there. */
	uiFixture?: string;
}

function optionsOf({ env = process.env, adb, uiFixture = UI_FIXTURE_APK, ...rest }: PhoneModuleOptions): PhoneProviderOptions {
	requireLive(env, PHONE_ENV.live, "a conformance run rents a cloud phone, billed by the minute");
	const settings = settingsFromEnv(env);
	if (!settings.apiKey) throw new Error(`set ${PHONE_ENV.key} to the phone harness API key`);
	return {
		apiKey: settings.apiKey,
		...(settings.platform ? { platform: settings.platform } : {}),
		...(settings.deviceId ? { deviceId: settings.deviceId } : {}),
		// Every adb the run spawns, from a path given as the adb option or by its setting, starts from this environment
		// with every adb variable dropped (adbCli's env), and this module's own names too: the API key has no business in
		// adb's environment. A transport given as the option is used as it is: it spawns nothing of this module's.
		adb: adb !== undefined && typeof adb !== "string" ? adb : adbCli(adb ?? settings.adb ?? "adb", { env: Object.fromEntries(Object.entries(env).filter(([name]) => !(Object.values(PHONE_ENV) as string[]).includes(name))) }),
		ledger: fileLedger(settings.ledgerPath ?? join(tmpdir(), "agentrun-phone-ledger.json")),
		maxLifetimeMs: RUN_MAX_LIFETIME_MS,
		// The Full ui cases act on the fixture. Without its APK they skip, each saying it is not installed, and the
		// report's notes say why (conformanceNotes). An iPhone installs no APK.
		apks: settings.platform !== "ios" && existsSync(uiFixture) ?[{ path: uiFixture, sha256: createHash("sha256").update(readFileSync(uiFixture)).digest("hex") }] : [],
		...rest,
	};
}

/** The provider the CLI runs. */
export async function createProvider(options: PhoneModuleOptions = {}): Promise<PhoneHarnessProvider> {
	return create(optionsOf(options));
}

/** The same provider, expecting phoned to report another version than its own: connect refuses it, for the drift.version case. */
export async function createDriftedProvider(options: PhoneModuleOptions = {}): Promise<PhoneHarnessProvider> {
	return create({ ...optionsOf(options), daemonVersion: "0.0.0-drift" });
}

/** The image a run names: a cloud phone has none to choose, so it is read back as its platform's name. */
export function conformanceImage({ env = process.env }: { env?: Env } = {}): string {
	return settingsFromEnv(env).platform === "ios" ? IOS_IMAGE : PHONE_IMAGE;
}

/**
 * The run's cap on phones alive at once: 1 on an iPhone, which one session at a time holds, so the run's iPhone makes way
 * for each case's own and a case that needs two at once skips as a single-device provider's. An Android run, whose
 * emulators are made fresh, has none.
 */
export function conformanceConcurrency({ env = process.env }: { env?: Env } = {}): number | undefined {
	return settingsFromEnv(env).platform === "ios" ? 1 : undefined;
}

export const conformanceNotes: string[] = [
	"phone-harness: a temporary cloud Android emulator, driven over adb, or with platform ios the account's own cloud iPhone, driven by its control API; an Android is billed by the minute, and a run's phones live at most 10 min",
	existsSync(UI_FIXTURE_APK)
		? `phone-harness: each phone gets the ui fixture installed (${UI_FIXTURE_APK}) for the Full ui cases`
		: `phone-harness: the ui fixture's APK is not at ${UI_FIXTURE_APK} (npm run build:ui-fixture builds it), so the Full ui cases skip: no phone has the fixture`,
];
