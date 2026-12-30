// The phone kind on the phone harness's cloud phones (phone-harness.com): a cloud Android rented by the minute through
// its HTTPS API, and driven over adb. connect() pushes phoned (daemon-android/, the phone's driver: one dex jar) to the
// phone when it lacks it, starts it as the shell user through app_process, and speaks the protocol to it over adb's
// exec: service: phoned answers the phone groups (exec, screen, input.touch, input.keys, apps, ui) on the phone itself.
// A cloud iPhone (driven by the API's control URL) is a later change: platform "ios" is refused for now.
//
// The library reads no environment: the API key and every setting are options (serve passes PHONE_HARNESS_API_KEY as
// apiKey). The vendor keeps no labels on a session, so the provider keeps its own in a ledger (an option: serve's store,
// in memory by default): list, attach, release and the janitor see only the sessions the ledger names, never another
// session on the same account.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { STATUS_CODES } from "node:http";
import { lookup as systemLookup } from "node:dns/promises";
import { type AddressInfo, createConnection, createServer } from "node:net";
import type { Duplex } from "node:stream";
import { basename, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { adbEnv } from "./child-env.js";
import { DaemonClient } from "./client.js";
import { CreateRequests, endedWords, labelsDiffer, otherSpecWords } from "./create-requests.js";
import { PHONE_GROUPS, PHONE_HARNESS } from "./descriptors/phone-harness.js";
import { addressBytes, checkAddress, type Cidr, cidrOf, inCidr } from "./docker/egress-table.js";
import { httpsBase, type Rest, rest } from "./hosted/rest.js";
import { RUN_SERVER_LABEL, serverRequestId } from "./labels.js";
import { type ComputerClient, type DaemonMethod, type DaemonMethods, type HelloResult, helloProblem } from "./protocol.js";
import {
	type AttachedComputer,
	type CallContext,
	type ComputerCapabilities,
	type ComputerConnection,
	type ComputerInfo,
	type ComputerProvider,
	type ComputerRef,
	type ComputerSpec,
	type CreateContext,
	type CreatedComputer,
	checkGpu,
	checkTenure,
	computerNameFor,
	type NetworkPolicy,
	type NetworkSpec,
	type Refusal,
	type ReleaseHow,
	runLifetimeMs,
} from "./provider.js";
import { type ComputerErrorCode, failAs, failFor, ok, type Result, vendorFail, withBrought } from "./result.js";
import { daemonWatch, redactWords, type ScreenWatch, type ScreenWatchHandlers, type WatchOptions } from "./screen-watch.js";
import { listTested } from "./test-connection.js";

/** This module's failures: one with code vendor names the phone harness. */
const fail = failFor("phone-harness");

/** The phone harness's API. */
export { PHONE_HARNESS_URL } from "./descriptors/phone-harness.js";
import { PHONE_HARNESS_URL } from "./descriptors/phone-harness.js";
/** The longest lifetime by default: a rented phone bills by the minute. */
export const DEFAULT_MAX_LIFETIME_MS = 30 * 60_000;
/** How long create waits for a phone to be ready by default: the service's own CLI waits 240 s. */
export const DEFAULT_READY_MS = 240_000;
/**
 * The live view's frame width when its caller asks none: phoned's own default (1280) is wider than a phone, so each
 * frame went at the screen's full size, about 2.2 times the pixels of a 1080-wide phone's at this width, over a link
 * to a cloud phone. The viewer fits the whole phone in its Screen tab, so 720 × 1600 still fills it.
 */
const PHONE_FRAME_WIDTH = 720;
/** How long one API request may take by default: a stalled request is cut off, and create's own calls stay bounded. */
const DEFAULT_REQUEST_MS = 30_000;
/** How long one adb call may take. */
const ADB_TIMEOUT_MS = 30_000;
/** The user every shell command on an Android runs as: shell, 2000. */
const SHELL_USER = "2000:2000";
/** phoned's jar in this package, built by npm run build:phoned beside the compiled modules. */
const DEFAULT_PHONED_PATH = fileURLToPath(new URL("./phoned.jar", import.meta.url));
/** Where phoned's jars and logs go on a phone: the shell user's own directory. */
const PHONE_TMP = "/data/local/tmp";
/** The most an adb reply may hold: every answer read here is a few lines, and a program's stream (open) has its own bound. */
const MAX_REPLY_BYTES = 1024 * 1024;
/** How long a jar push may take: about 70 KB, over a link to a cloud phone. */
const PUSH_TIMEOUT_MS = 120_000;
/** How long phoned may take to start and answer hello: app_process starts a runtime first. */
const HELLO_TIMEOUT_MS = 30_000;
/**
 * How long a phoned whose connection closed has to exit before the next phoned on its phone kills it: once its stdin
 * ends it gives its running requests 3 s, lets go of the phone's accessibility and exits.
 */
const PHONED_EXIT_S = 10;
/** How long a killed phoned has to be gone. */
const PHONED_KILL_S = 2;

/**
 * A phoned's process on its phone: its pid and its start time (/proc/<pid>/stat's 22nd field, in clock ticks since
 * boot), which together name it even once the pid is another process's.
 */
interface PhonedProcess {
	pid: number;
	start: string;
}

/**
 * A shell command for the phone that waits until the process is gone (a zombie counts: it holds nothing; so does
 * another process that took its pid), up to PHONED_EXIT_S; then kills it and waits PHONED_KILL_S more. Its last line is
 * exited, killed or running. /proc/<pid>/stat less its "<pid> (<name>) " gives the state as $1 and the start time as ${20}.
 */
function untilGone({ pid, start }: PhonedProcess): string {
	const wait = (seconds: number) => `n=0; while alive && [ $n -lt ${seconds * 10} ]; do sleep 0.1; n=$((n+1)); done`;
	return `p=${pid}; t=${start}; alive() { s=$(cat /proc/$p/stat 2>/dev/null) || return 1; s=\${s##*") "}; set -- $s; [ "$1" != Z ] && [ "\${20}" = "$t" ]; }; ${wait(PHONED_EXIT_S)}; alive || { echo exited; exit 0; }; kill -9 $p 2>/dev/null; ${wait(PHONED_KILL_S)}; alive && echo running || echo killed`;
}

const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

/** One phone this provider made, as its ledger keeps it. */
export interface PhoneLedgerEntry {
	/** The session's id, the computer's id. */
	id: string;
	/** The computer's name, its request's (computerNameFor): a create of the same request finds the phone by it. */
	name: string;
	labels: Record<string, string>;
	/** The image create was asked for, read back as asked. */
	image: string;
	/** When the service ends the session, ISO time. */
	deadline: string;
	/**
	 * The Idempotency-Key of a create not answered yet: the entry is put before the POST, under the id pending-<key>,
	 * so a phone made under a create whose answer and recovery were both lost is still found. list() takes the account's
	 * session whose request_key is exactly this key as the entry's phone.
	 */
	request?: string;
	/**
	 * When release sent the phone's DELETE, ISO time. The service ends a session asynchronously (live run 7): the
	 * entry is kept, marked, until the phone's own GET is a 404. A phone so marked is not listed, and attach, connect
	 * and network answer not_found, as for a deleted computer; a second release of it is ok.
	 */
	released?: string;
}

/** The ledger's id for a create not answered yet. */
const pendingId = (requestKey: string) => `pending-${requestKey}`;
/** The Idempotency-Key of a request: every create of one request id sends the same key, so the service can tell them one. */
const requestKeyOf = (requestId: string) => createHash("sha256").update(requestId, "utf8").digest("hex");
/**
 * How a spec differs from a phone of its request, as the ledger reads it back: its labels and its image, every field of
 * a spec check() lets a phone ask for but its network (always open) and its lifetime (each create counts its own).
 */
function phoneDiffer(spec: ComputerSpec, labels: Record<string, string>, image: string, seen: string): string[] {
	const differ = labelsDiffer(spec.labels ?? {}, labels, seen);
	if (spec.image !== image) differ.push(`image: asked ${spec.image}, ${seen} ${image}`);
	return differ;
}

/** Where the provider keeps its phones' labels: the vendor keeps none. Each call may be sync or async. */
export interface PhoneLedger {
	put(entry: PhoneLedgerEntry): void | Promise<void>;
	/** entry put only while the ledger holds none under its id, in one step (two writers never both put it): whether it was. */
	claim(entry: PhoneLedgerEntry): boolean | Promise<boolean>;
	get(id: string): PhoneLedgerEntry | undefined | Promise<PhoneLedgerEntry | undefined>;
	list(): PhoneLedgerEntry[] | Promise<PhoneLedgerEntry[]>;
	remove(id: string): void | Promise<void>;
	/** Consumes the exact row, optionally claiming an assigned ID in the same operation. An existing target wins. */
	consume?(was: PhoneLedgerEntry, into?: PhoneLedgerEntry): boolean | Promise<boolean>;
	/** Changes an assigned row only while it still matches the one read. */
	swap?(was: PhoneLedgerEntry, entry: PhoneLedgerEntry): boolean | Promise<boolean>;
}

/** A ledger in this process's memory: the default, and enough for one process that makes and ends its phones. */
export function memoryLedger(): PhoneLedger {
	const entries = new Map<string, PhoneLedgerEntry>();
	return {
		put: (entry) => void entries.set(entry.id, structuredClone(entry)),
		claim: (entry) => !entries.has(entry.id) && (entries.set(entry.id, structuredClone(entry)), true),
		consume: (was, into) => {
			if (JSON.stringify(entries.get(was.id)) !== JSON.stringify(was)) return false;
			entries.delete(was.id);
			if (into && into.id !== was.id && !entries.has(into.id)) entries.set(into.id, structuredClone(into));
			return true;
		},
		swap: (was, entry) => {
			if (was.id !== entry.id || JSON.stringify(entries.get(was.id)) !== JSON.stringify(was)) return false;
			entries.set(entry.id, structuredClone(entry));
			return true;
		},
		get: (id) => structuredClone(entries.get(id)),
		list: () => [...entries.values()].map((entry) => structuredClone(entry)),
		remove: (id) => void entries.delete(id),
	};
}

type PhoneLedgerRow =
	| { readonly kind: "pending"; readonly entry: PhoneLedgerEntry; readonly request: string }
	| { readonly kind: "active"; readonly entry: PhoneLedgerEntry }
	| { readonly kind: "released"; readonly entry: PhoneLedgerEntry };

function ledgerRow(entry: PhoneLedgerEntry): PhoneLedgerRow {
	if (entry.request !== undefined) return { kind: "pending", entry, request: entry.request };
	return { kind: entry.released === undefined ? "active" : "released", entry };
}

type PhoneLedgerChange =
	| { readonly kind: "claim-request" | "claim-release"; readonly entry: PhoneLedgerEntry }
	| { readonly kind: "claim-session" | "record-session"; readonly pending: PhoneLedgerEntry; readonly entry: PhoneLedgerEntry }
	| { readonly kind: "refresh-session" | "mark-released"; readonly was: PhoneLedgerEntry; readonly entry: PhoneLedgerEntry }
	| { readonly kind: "forget"; readonly id: string; readonly was?: PhoneLedgerEntry };

/** A ledger call that threw: the store could not be read or written. */
class LedgerFailure extends Error {}

/** The ledger with every throw, sync or async, made a LedgerFailure in words. */
function guardedLedger(ledger: PhoneLedger) {
	const guard =
		<A extends unknown[], T>(how: "read" | "written", call: (...args: A) => T | Promise<T>) =>
		async (...args: A): Promise<T> => {
			try {
				return await call(...args);
			} catch (error) {
				throw new LedgerFailure(`the phone ledger could not be ${how}: ${error instanceof Error ? error.message : String(error)}`);
			}
		};
	return {
		get: guard("read", (id: string) => ledger.get(id)),
		list: guard("read", () => ledger.list()),
		atomic: ledger.consume !== undefined,
		move: guard("written", async (change: PhoneLedgerChange): Promise<boolean | void> => {
			switch (change.kind) {
				case "claim-request":
				case "claim-release":
					return ledger.claim(change.entry);
				case "claim-session":
				case "record-session":
					if (ledger.consume) return ledger.consume(change.pending, change.entry);
					if (change.kind === "claim-session") {
						const claimed = await ledger.claim(change.entry);
						await ledger.remove(change.pending.id);
						return claimed;
					}
					await ledger.put(change.entry);
					return ledger.remove(change.pending.id);
				case "refresh-session":
				case "mark-released":
					return ledger.swap ? ledger.swap(change.was, change.entry) : ledger.put(change.entry);
				case "forget":
					return change.was && ledger.consume ? ledger.consume(change.was) : ledger.remove(change.id);
			}
		}),
	};
}

/** fn's result, or a ledger that failed as a result in words: a provider's calls answer, never throw. */
async function ledgerSafe<T>(fn: () => Promise<Result<T>>): Promise<Result<T>> {
	try {
		return await fn();
	} catch (error) {
		if (error instanceof LedgerFailure) return vendorFail("phone-harness",error.message);
		throw error;
	}
}

/** What one adb call gave: its exit code and output. */
export interface AdbResult {
	exitCode: number;
	stdout: Buffer;
	stderr: string;
}

/**
 * How the provider reaches adb. A spawned process's argv is in /proc for every user of the host, so no secret goes
 * there: the phone's endpoint goes only to the local adb server, over its socket (server), and the unlock code only
 * through a spawned adb's stdin (run's input). A spawned adb names its device by the adb server's transport id.
 */
export interface AdbTransport {
	/**
	 * Runs adb with args, and input on its stdin when given. A result in words when adb could not run at all (missing,
	 * timed out); otherwise its exit code and output, whatever they are. The words never hold the args or the input.
	 */
	run(args: string[], options: { timeoutMs: number; signal?: AbortSignal; input?: string }): Promise<Result<AdbResult>>;
	/**
	 * One request to the local adb server by its socket protocol (host:connect:<endpoint>, host:disconnect:<endpoint>,
	 * host:devices-l), starting the server first if need be: the answer's words. With transport, the socket is bound to
	 * that phone first (host:transport-id:<id>) and the service is one of the phone's (shell:<command>), answered with
	 * its output: how the unlock code reaches the phone with no argv holding it. The words never hold the request.
	 */
	server(service: string, options: { timeoutMs: number; transport?: string }): Promise<Result<string>>;
	/**
	 * A service of the phone on transport (exec:<command>) as a stream both ways: the adb server's socket, bound to the
	 * phone and then to the service, which carries the command's stdin and stdout raw once both answered OKAY. How phoned
	 * is started and spoken to. The stream comes paused, so nothing is lost before the caller listens: it resumes it. The
	 * words never hold the service.
	 */
	open(service: string, options: { timeoutMs: number; transport: string }): Promise<Result<Duplex>>;
	/**
	 * The address a phone's host is reached at, which the endpoint of host:connect then names, so what was checked is what
	 * adb connects to: a public one, or a failure in words that never hold the host or its addresses. A transport without
	 * it is given the host as the phone harness names it.
	 */
	resolve?(host: string): Promise<Result<string>>;
	/**
	 * Stops the adb server this transport started for itself, if it did; the next request starts another. The provider
	 * calls it once no connection to any of its phones is left. A transport over a server of someone else's has none.
	 */
	stop?(options: { timeoutMs: number }): Promise<void>;
}

/** One adb call on a connected phone: the args after its -t <transport id>, a bound, and stdin. */
type AdbRun = (args: string[], options?: { timeoutMs?: number; signal?: AbortSignal }) => Promise<Result<AdbResult>>;

/** A loopback port nothing listens on: the system picks it. */
const freePort = () =>
	new Promise<number>((resolve, reject) => {
		const probe = createServer();
		probe.on("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const { port } = probe.address() as AddressInfo;
			probe.close(() => resolve(port));
		});
	});

/**
 * The adb CLI (Android platform-tools) at path, by execFile, never a shell, and the adb server it starts on the
 * loopback, spoken to by its socket protocol.
 *
 * Without port the server is this transport's own, on a free port picked at its first use, and stop() ends it: an adb
 * server runs as the user of whoever started it, so on a host that ends a run by ending its user's processes, one
 * shared by several runs would end with the run that started it and take every other run's phone along. With port it is
 * the server there, started if need be and never stopped here.
 *
 * env is the environment the host passes: a spawned adb, and the adb server it starts, hold its ADB_ENV_NAMES alone
 * (adbEnv), never a key, and none of the variables that point adb at another server or device (ADB_SERVER_SOCKET,
 * ANDROID_ADB_SERVER_ADDRESS, ANDROID_SERIAL, ...) than its socket requests reach. The library reads no environment of
 * its own: the provider passes its env, the conformance module process.env. Without env, adb starts with none, and a
 * bare "adb" is found only on the default path: pass env, or adb's absolute path.
 *
 * lookup finds a host name's addresses, all of them; default the system's.
 */
export function adbCli(path = "adb", { port: given, env, lookup = systemAddresses }: { port?: number; env?: Readonly<Record<string, string | undefined>>; lookup?: (host: string) => Promise<string[]> } = {}): AdbTransport {
	// Every spawned adb names the server the socket requests go to: without -P it would take its own default, 5037 or
	// ANDROID_ADB_SERVER_PORT, and start or ask another server.
	const spawnEnv = adbEnv(env);
	let picked: Promise<number> | undefined;
	const portNow = () => (given === undefined ? (picked ??= freePort()) : Promise.resolve(given));
	const run: AdbTransport["run"] = async (args, options) => {
		let port: number;
		try {
			port = await portNow();
		} catch (error) {
			picked = undefined;
			return vendorFail("phone-harness", `no free loopback port for the adb server: ${(error as Error).message}`);
		}
		return spawned(port, args, options);
	};
	const spawned = (port: number, args: string[], { timeoutMs, signal, input }: Parameters<AdbTransport["run"]>[1]) =>
		new Promise<Result<AdbResult>>((resolve) => {
			const child = execFile(path, ["-P", String(port), ...args], { encoding: "buffer", env: spawnEnv, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: MAX_REPLY_BYTES, ...(signal ? { signal } : {}) }, (error, stdout, stderr) => {
				const code = (error as NodeJS.ErrnoException | null)?.code;
				if (code === "ENOENT") {
					return resolve(fail("not_found", `the phone provider needs adb (Android platform-tools) on this machine: ${path} is not there; install platform-tools or give the provider's adb option`));
				}
				if (error && (code as unknown) === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return resolve(overLimit("adb"));
				if (error && (error as { killed?: boolean }).killed) return resolve(fail("timeout", `adb did not finish within ${timeoutMs / 1000} s, so it was killed`));
				if (error && signal?.aborted) return resolve(fail("aborted", "adb was aborted"));
				if (error && typeof (error as { code?: unknown }).code !== "number") return resolve(vendorFail("phone-harness",`adb could not run: ${error.message.split("\n")[0]}`));
				resolve(ok({ exitCode: typeof code === "number" ? code : error ? 1 : 0, stdout: Buffer.from(stdout), stderr: Buffer.from(stderr).toString("utf8") }));
			});
			// stdin always ends, so no adb waits on it; it carries the input when there is one.
			child.stdin?.on("error", () => undefined);
			child.stdin?.end(input ?? "");
		});
	let started: Promise<Result<AdbResult>> | undefined;
	/** The adb server, started once: a failed start is tried again by the next request. The start it answers with is the
	 *  one a request went to, for forgetEnded. */
	const serverUp = async (timeoutMs: number): Promise<Result<typeof started>> => {
		const used = (started ??= run(["start-server"], { timeoutMs }));
		const start = await used;
		if (!start.ok || start.value.exitCode !== 0) {
			started = undefined;
			picked = undefined; // Another program may have taken the port meanwhile: the next start picks again.
			return start.ok ? vendorFail("phone-harness",`adb start-server failed: ${start.value.stderr.trim().split("\n")[0] || `exit code ${start.value.exitCode}`}`) : start;
		}
		return ok(used);
	};
	/**
	 * Whether a request that failed with `error` found no adb server: it can end while its host lives (a stop signal sent
	 * to every process there). The start `used` is forgotten then, so the next request starts a server; one that another
	 * request started meanwhile stays.
	 */
	const forgetEnded = (error: Error, used: typeof started): boolean => {
		if ((error as NodeJS.ErrnoException).code !== "ECONNREFUSED") return false;
		if (started === used) started = undefined;
		return true;
	};
	const frame = (request: string) => `${Buffer.byteLength(request).toString(16).padStart(4, "0")}${request}`;
	const server: AdbTransport["server"] = async (service, options) => {
		let unsent = false;
		const answer = await ask(service, options, () => (unsent = true));
		// A server that had ended was sent nothing, so the request is made once more, to a new one. Not one for a phone: a
		// new server gives its transport ids anew.
		return unsent && options.transport === undefined ? ask(service, options) : answer;
	};
	const ask = async (service: string, { timeoutMs, transport }: Parameters<AdbTransport["server"]>[1], ended?: () => void): Promise<Result<string>> => {
		const what = serviceWords(service);
		const up = await serverUp(timeoutMs);
		if (!up.ok) return up;
		const port = await portNow();
		return new Promise((resolve) => {
			// The answer's pieces, joined once, when it has ended.
			let pieces: Buffer[] = [];
			let size = 0;
			let settled = false;
			// With a transport: first host:transport-id, whose OKAY binds the socket to the phone; then the service.
			let bound = transport === undefined;
			const done = (result: Result<string>) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				socket.destroy();
				resolve(result);
			};
			const socket = createConnection({ host: "127.0.0.1", port });
			const timer = setTimeout(() => done(fail("timeout", `the adb server did not answer ${what} within ${timeoutMs / 1000} s`)), timeoutMs);
			socket.on("connect", () => socket.write(frame(bound ? service : `host:transport-id:${transport}`)));
			socket.on("data", (chunk) => {
				if (settled) return;
				pieces.push(chunk);
				size += chunk.length;
				if (size > MAX_REPLY_BYTES) return done(overLimit(what));
				if (bound || size < 4) return;
				const buffer = Buffer.concat(pieces);
				const status = buffer.subarray(0, 4).toString("latin1");
				if (status !== "OKAY") return done(adbAnswer(buffer, `host:transport-id:${transport}`));
				pieces = [buffer.subarray(4)];
				size -= 4;
				bound = true;
				socket.write(frame(service));
			});
			socket.on("error", (error) => {
				if (forgetEnded(error, up.value)) ended?.();
				done(vendorFail("phone-harness",`the adb server on 127.0.0.1:${port} could not be reached for ${what}: ${error.message}`));
			});
			socket.on("close", () => {
				if (!bound) return done(vendorFail("phone-harness",`the adb server closed host:transport-id:${transport} before it answered`));
				const buffer = Buffer.concat(pieces);
				// A phone's service answers OKAY and then its output, with no length: the output is what follows.
				if (transport !== undefined && buffer.subarray(0, 4).toString("latin1") === "OKAY") return done(ok(buffer.subarray(4).toString("utf8")));
				done(adbAnswer(buffer, what));
			});
		});
	};
	const open: AdbTransport["open"] = async (service, { timeoutMs, transport }) => {
		const what = serviceWords(service);
		const up = await serverUp(timeoutMs);
		if (!up.ok) return up;
		const port = await portNow();
		return new Promise((resolve) => {
			let buffer = Buffer.alloc(0);
			let settled = false;
			// First host:transport-id, whose OKAY binds the socket to the phone; then the service, whose OKAY hands the
			// socket over to it.
			let asking = `host:transport-id:${transport}`;
			const socket = createConnection({ host: "127.0.0.1", port });
			/** The adb server's refusal: its answer is never OKAY here, so it is always a failure. */
			const refused = (raw: Buffer, of: string): Result<Duplex> => {
				const answer = adbAnswer(raw, of);
				return answer.ok ? vendorFail("phone-harness",`the adb server answered ${of} without OKAY`) : answer;
			};
			const done = (result: Result<Duplex>) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				socket.off("data", onData);
				socket.off("error", onError);
				socket.off("close", onClose);
				if (!result.ok) socket.destroy();
				resolve(result);
			};
			const onData = (chunk: Buffer) => {
				buffer = Buffer.concat([buffer, chunk]);
				while (!settled && buffer.length >= 4) {
					const status = buffer.subarray(0, 4).toString("latin1");
					// FAIL is followed by its length, four hex digits, and that many bytes of words: wait for them, or for the
					// close that ends them. Without a length there is nothing to wait for.
					if (status !== "OKAY") {
						const length = Number.parseInt(buffer.subarray(4, 8).toString("latin1"), 16);
						if (status === "FAIL" && (buffer.length < 8 || buffer.length < 8 + length)) return;
						return done(refused(buffer, asking === service ? what : asking));
					}
					buffer = buffer.subarray(4);
					if (asking !== service) {
						asking = service;
						socket.write(frame(service));
						continue;
					}
					// The service's stream from here on: what came after its OKAY is the first of it.
					socket.pause();
					if (buffer.length > 0) socket.unshift(buffer);
					return done(ok(socket));
				}
			};
			const onError = (error: Error) => {
				forgetEnded(error, up.value);
				done(vendorFail("phone-harness",`the adb server on 127.0.0.1:${port} could not be reached for ${what}: ${error.message}`));
			};
			const onClose = () => done(buffer.length >= 4 ? refused(buffer, asking === service ? what : asking) : vendorFail("phone-harness",`the adb server closed ${asking === service ? what : asking} before it answered`));
			const timer = setTimeout(() => done(fail("timeout", `the adb server did not answer ${what} within ${timeoutMs / 1000} s`)), timeoutMs);
			socket.on("connect", () => socket.write(frame(asking)));
			socket.on("data", onData);
			socket.on("error", onError);
			socket.on("close", onClose);
		});
	};
	const resolve: AdbTransport["resolve"] = async (host) => {
		const found = await lookup(host).catch((): string[] => []);
		if (found.length === 0) return vendorFail("phone-harness", "the address of the phone's adb endpoint could not be found");
		if (!found.every(isPublic)) return vendorFail("phone-harness", "the phone's adb endpoint is not at a public address, so it is not connected to");
		// An IPv4 address first: a host without a way to IPv6 would reach none of the others.
		const address = found.find((one) => !one.includes(":")) ?? found[0];
		return ok(address.includes(":") ? `[${address}]` : address);
	};
	if (given !== undefined) return { run, server, open, resolve };
	const stop: AdbTransport["stop"] = async ({ timeoutMs }) => {
		if (started === undefined) return;
		await started;
		await run(["kill-server"], { timeoutMs });
		started = undefined;
		picked = undefined;
	};
	return { run, server, open, resolve, stop };
}

const systemAddresses = async (host: string) => (await systemLookup(host, { all: true })).map(({ address }) => address);

/** GKE's default Service range: public address space on paper, a cluster's own where the server runs in one. */
const CLUSTER = cidrOf("34.118.224.0/20") as Cidr;
const isPublic = (address: string): boolean => {
	const bytes = addressBytes(address);
	return bytes !== undefined && checkAddress(bytes, []).ok && !inCidr(bytes, CLUSTER);
};

/** A reply over MAX_REPLY_BYTES, which is read no further. */
const overLimit = (what: string): Result<never> => vendorFail("phone-harness", `the answer to ${what} is over the ${MAX_REPLY_BYTES / 1024 / 1024} MiB limit of a phone's reply`);

/** A service as error words name it: its kind and first word, never the rest (a shell command's code, an endpoint). */
export function serviceWords(service: string): string {
	const [kind, rest = ""] = service.split(/:(.*)/s);
	return `${kind}:${rest.split(/[\s:]/)[0]}`;
}

/**
 * The adb server's answer: OKAY, or FAIL and its words, each optionally followed by a length-prefixed message. FAIL's
 * words may name the phone's endpoint: they are redacted.
 */
export function adbAnswer(raw: Buffer, what: string): Result<string> {
	const status = raw.subarray(0, 4).toString("latin1");
	const rest = raw.subarray(4);
	const length = rest.length >= 4 ? Number.parseInt(rest.subarray(0, 4).toString("latin1"), 16) : Number.NaN;
	const message = Number.isSafeInteger(length) && length >= 0 && rest.length >= 4 + length ? rest.subarray(4, 4 + length).toString("utf8") : rest.toString("utf8");
	if (status === "OKAY") return ok(message);
	if (status === "FAIL") return vendorFail("phone-harness",`the adb server refused ${what}: ${redactWords(message.trim())}`);
	return vendorFail("phone-harness",`the adb server answered ${what} with ${JSON.stringify(raw.subarray(0, 40).toString("latin1"))}, not OKAY or FAIL`);
}

export interface PhoneProviderOptions {
	/** The phone harness API key; serve passes PHONE_HARNESS_API_KEY. Never logged, never in an error. */
	apiKey: string;
	/** Which phone: "android", a temporary cloud emulator (the default). "ios" is refused until it is built. */
	platform?: "android" | "ios";
	/** The API's base URL, https alone; default PHONE_HARNESS_URL. */
	baseUrl?: string;
	/** fetch; default the global one. Tests give a fake. */
	fetch?: typeof globalThis.fetch;
	/** How adb is reached (AdbTransport), or the adb CLI's path; default adbCli("adb"). */
	adb?: AdbTransport | string;
	/** Where the provider's phones and their labels are kept; default memoryLedger(). */
	ledger?: PhoneLedger;
	/** The longest lifetime; default 30 min. */
	maxLifetimeMs?: number;
	/** How long create waits for a phone to be ready; default 240 s. */
	readyMs?: number;
	/** How often create asks whether the phone is ready; default 2 s. */
	pollMs?: number;
	/** The longest one API request may take; default 30 s. A readiness read takes no longer than readyMs has left. */
	requestMs?: number;
	/** The clock: ms since the epoch, and a wait. Tests give a fake that moves at once. */
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	/** A signal that fires after ms, which bounds a request; default AbortSignal.timeout. Tests give one they fire. */
	timeout?: (ms: number) => AbortSignal;
	/** When a phone that owes an answer and sends nothing counts as silent (watched); default PHONE_SILENCE. */
	silence?: Silence;
	/** The version phoned's hello must report; default the provider's own. Only the conformance drift case sets another. */
	daemonVersion?: string;
	/** phoned, the phone's driver, as its jar (npm run build:phoned); default this package's dist/phoned.jar. */
	phoned?: string;
	/**
	 * APK files installed on each phone before phoned starts there (`pm install -r`), as the conformance run installs the
	 * ui fixture (npm run build:ui-fixture): each one's absolute path on this machine and the sha256 its bytes must have.
	 * One not there, or whose bytes are not its pin, refuses create before a phone is rented, and connect. Default env's
	 * PHONE_HARNESS_APKS, else none. A connect that cannot install one fails in words.
	 */
	apks?: readonly PinnedApk[];
	/** The host's own variables its descriptor declares (hostEnv): PHONE_HARNESS_APKS, the server's apks, and what adb
	 *  reads (ADB_ENV_NAMES), the only environment an adb this provider runs starts with. */
	env?: Readonly<Record<string, string | undefined>>;
}

/** How long a phone may owe an answer and send nothing before it is pinged once, and how long that ping may take. */
export type Silence = { readonly afterMs: number; readonly pingMs: number };
/** phoned answers a ping while other calls run, so a long command is never silence. The ping's time is a slow phone's. */
const PHONE_SILENCE: Silence = { afterMs: 15_000, pingMs: 15_000 };

/** An APK the provider installs: its file's absolute path, and the sha256 of its bytes (64 lowercase hex digits). */
export type PinnedApk = { readonly path: string; readonly sha256: string };

const SHA256 = /^[0-9a-f]{64}$/;
const pinned = (apk: unknown): apk is PinnedApk =>
	typeof apk === "object" && apk !== null && typeof (apk as PinnedApk).path === "string" && isAbsolute((apk as PinnedApk).path) && typeof (apk as PinnedApk).sha256 === "string" && SHA256.test((apk as PinnedApk).sha256);

/** PHONE_HARNESS_APKS as the apks option: a comma list of <absolute path>@sha256:<hex>; unset or blank, none. */
function apksOf(value: string | undefined): PinnedApk[] {
	return (value ?? "").split(",").map((one) => one.trim()).filter((one) => one !== "").map((one) => {
		const at = one.lastIndexOf("@sha256:");
		const apk = { path: one.slice(0, Math.max(at, 0)), sha256: one.slice(at + "@sha256:".length) };
		if (at < 0 || !pinned(apk)) throw new Error(`PHONE_HARNESS_APKS is a comma list of <absolute path>@sha256:<64 hex digits>, the APKs every phone installs: ${show(one)} is not one`);
		return apk;
	});
}

/** The phone-harness provider from its options alone; throws in words when one is missing or wrong. */
export async function create(options: PhoneProviderOptions): Promise<PhoneHarnessProvider> {
	return new PhoneHarnessProvider(options);
}

/** The conformance CLI's module for the phone harness. */
export const conformance = () => import("./conformance/phone-harness.js");

const show = (value: unknown) => JSON.stringify(value) ?? String(value);
const decoder = new TextDecoder();

/** The way to a phone over adb: its endpoint and the code that unlocks it. */
interface AdbLink {
	readonly host: string;
	readonly port: number;
	readonly code: string;
}

/**
 * `adb` as a link, in the vendor's shapes alone (OpenAPI SessionAdb): a DNS name, a port, and a code ph_ and base32
 * letters. undefined for anything outside these characters, which never reaches adb.
 */
function linkOf(adb: { host?: unknown; port?: unknown; code?: unknown } | null | undefined): AdbLink | undefined {
	const { host, port, code } = adb ?? {};
	if (typeof host !== "string" || !/^[A-Za-z0-9.:-]+$/.test(host) || typeof port !== "number" || !Number.isSafeInteger(port) || typeof code !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(code)) return undefined;
	return { host, port, code };
}

/** A connect the way to a phone turned away, and how. */
const refusedBy = (refusal: "connection" | "device" | "locked", message: string): Result<never> => ({ ok: false, error: { code: "vendor", vendor: "phone-harness", message, refusal } });

/**
 * What tells one phone from another, and from itself started again: the boot id of the kernel it runs on, and when its
 * first program started, in ticks since that boot. The ticks alone are near the same on every phone, so an answer
 * without the boot id tells nothing (markOf).
 */
const PHONE_MARK = `shell:echo "mark $(cat /proc/sys/kernel/random/boot_id 2>/dev/null):$(cut -d ' ' -f 22 /proc/1/stat)"`;
const markOf = (answer: string): string | undefined => /^mark ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:\d+)\s*$/.exec(answer)?.[1];

interface Session {
	id: string;
	state: "provisioning" | "ready" | "error" | "closing";
	expires_at?: number;
	error?: string;
	adb?: { host?: string; port?: number; code?: string } | null;
	/** The Idempotency-Key the session was made under. */
	request_key?: string;
}

export class PhoneHarnessProvider implements ComputerProvider {
	readonly id = "phone-harness";
	readonly version = VERSION;
	readonly #apiKey: string;
	readonly #baseUrl: string;
	readonly #fetch?: typeof globalThis.fetch;
	/** The API's client (hosted/rest.ts); a call with headers of its own (a create's Idempotency-Key) gets one of its own. */
	readonly #rest: Rest;
	readonly #adb: AdbTransport;
	readonly #ledger: ReturnType<typeof guardedLedger>;
	/** Each create in flight, and the names of the phones this provider ended (create-requests.ts). Past this process, the
	 *  ledger's released entry is what holds, until the service has ended the phone. */
	readonly #requests = new CreateRequests();
	/** The Idempotency-Keys whose pending entry a create here claimed, kept until it is removed: a pending entry of one is
	 *  this provider's own (no create of it is in flight, CreateRequests shares those), so a retry here sends the POST. */
	readonly #claimed = new Set<string>();
	readonly #maxLifetimeMs: number;
	readonly #readyMs: number;
	readonly #pollMs: number;
	readonly #now: () => number;
	readonly #sleep: (ms: number) => Promise<void>;
	readonly #silence: Silence;
	readonly #requestMs: number;
	readonly #timeout: (ms: number) => AbortSignal;
	readonly #daemonVersion: string;
	/** How many open connections hold each endpoint's adb transport: the last to let go disconnects it. */
	readonly #holders = new Map<string, number>();
	/** Each endpoint's host:disconnect still on its way: a connect to that endpoint waits for it before its own. */
	readonly #leaving = new Map<string, Promise<unknown>>();
	/** The adb server's stop once no endpoint is held or leaving: a connect waits for it, then starts the server anew. */
	#stopping: Promise<unknown> | undefined;
	/**
	 * Each endpoint's phoned, started by its first connection and shared by all of them, as its adb transport is: a phone
	 * has one accessibility connection to give. The last holder's release ends it before the disconnect.
	 */
	readonly #daemons = new Map<string, Promise<Result<Phoned>>>();
	/**
	 * Each endpoint's last phoned, by its process on the phone, until it is seen gone: the next phoned there starts only
	 * once it is (#lastGone), since it holds the phone's one accessibility connection until it exits, after its
	 * connection closed.
	 */
	readonly #lastPhoned = new Map<string, PhonedProcess>();
	readonly #phonedPath: string;
	readonly #apks: readonly PinnedApk[];
	/**
	 * What each phone read of itself at its first connect (PHONE_MARK), and the host it was reached at, by session id: a
	 * later connect that reads another is of another phone, or of one that started again, and nothing is sent to it. No
	 * mark: that connect read none, so the phone gets no new way in (renewLine), whatever a later one reads.
	 */
	readonly #marks = new Map<string, { readonly mark: string | undefined; readonly host: string }>();
	/** The adb link renewLine was given, by session id: a connect after it takes that one alone. undefined: it got none. */
	readonly #renewed = new Map<string, AdbLink | undefined>();
	/** Each phone host's address (AdbTransport.resolve), by host:port, kept while a connection to it is held: every one of
	 *  them uses the same, as the adb server keeps one transport per endpoint. */
	readonly #addresses = new Map<string, Promise<Result<string>>>();
	/** The endpoints whose connection went silent (watched): the adb server may still list its transport as a device. */
	readonly #silent = new Set<string>();
	/** The phones whose DELETE has begun: none of them gets a new way in. */
	readonly #ending = new Set<string>();
	/** Each file the provider puts on its phones (phoned's jar, the APKs), read once: its bytes' sha256 names it there. */
	readonly #files = new Map<string, Promise<Result<PhoneFile>>>();

	constructor(options: PhoneProviderOptions) {
		const { apiKey, platform = "android" } = options ?? ({} as PhoneProviderOptions);
		if (typeof apiKey !== "string" || apiKey === "") throw new Error("the phone-harness provider needs options.apiKey: serve passes PHONE_HARNESS_API_KEY");
		if (platform === "ios") throw new Error('platform "ios" is not offered yet: the phone-harness provider rents a cloud Android; an iPhone is a later change');
		if (platform !== "android") throw new Error(`platform ${show(platform)} is not one of android, ios`);
		this.#apiKey = apiKey;
		this.#baseUrl = httpsBase(options.baseUrl ?? PHONE_HARNESS_URL, "the phone harness URL");
		this.#fetch = options.fetch;
		const adb = options.adb;
		if (adb !== undefined && typeof adb !== "string" && !(typeof adb?.run === "function" && typeof adb?.server === "function" && typeof adb?.open === "function")) {
			throw new Error("options.adb is the adb CLI's path, or a transport with run(), server() and open()");
		}
		this.#phonedPath = options.phoned ?? DEFAULT_PHONED_PATH;
		const apks = options.apks ?? apksOf(options.env?.PHONE_HARNESS_APKS);
		if (!Array.isArray(apks) || !apks.every(pinned)) throw new Error(`options.apks ${show(options.apks)} is not a list of { path, sha256 }: an APK file's absolute path and its sha256, 64 lowercase hex digits`);
		this.#apks = apks.map(({ path, sha256 }) => ({ path, sha256 }));
		this.#adb = adb === undefined || typeof adb === "string" ? adbCli(adb ?? "adb", { env: options.env ?? {} }) : adb;
		this.#ledger = guardedLedger(options.ledger ?? memoryLedger());
		this.#maxLifetimeMs = options.maxLifetimeMs ?? DEFAULT_MAX_LIFETIME_MS;
		if (!(Number.isSafeInteger(this.#maxLifetimeMs) && this.#maxLifetimeMs > 0)) throw new Error(`maxLifetimeMs ${show(options.maxLifetimeMs)} is not a whole number of milliseconds above 0`);
		this.#readyMs = options.readyMs ?? DEFAULT_READY_MS;
		this.#pollMs = options.pollMs ?? 2000;
		this.#now = options.now ?? (() => Date.now());
		this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
		this.#requestMs = options.requestMs ?? DEFAULT_REQUEST_MS;
		if (!(Number.isSafeInteger(this.#requestMs) && this.#requestMs > 0)) throw new Error(`requestMs ${show(options.requestMs)} is not a whole number of milliseconds above 0`);
		this.#timeout = options.timeout ?? ((ms) => AbortSignal.timeout(ms));
		this.#silence = options.silence ?? PHONE_SILENCE;
		this.#daemonVersion = options.daemonVersion ?? VERSION;
		this.#rest = this.#client();
	}

	capabilities(): ComputerCapabilities {
		return {
			kind: "android",
			os: "android",
			daemon: "none",
			lifetime: "vendor",
			listing: "bulk",
			network: [...PHONE_HARNESS.network],
			isolation: "vm",
			groups: [...PHONE_GROUPS],
			maxLifetimeMs: this.#maxLifetimeMs,
			release: ["delete"],
		};
	}

	check(spec: ComputerSpec): Refusal[] {
		const refusals = checkTenure({ lifetimeMs: spec?.lifetimeMs, owner: spec?.owner }, this.capabilities(), "phone harness");
		if (typeof spec?.image !== "string" || spec.image === "") refusals.push({ field: "image", message: "image is required: a name the phone is read back by (a cloud Android has no image to choose)" });
		if (spec?.network !== "open") refusals.push({ field: "network", message: `network ${show(spec?.network)}: a cloud phone's network is open, and it cannot be closed or narrowed` });
		if (spec?.user !== undefined) refusals.push({ field: "user", message: "user: a cloud phone has no user to choose; every command runs as the phone's shell user" });
		for (const field of ["cpus", "memoryMb", "pids", "workdir"] as const) {
			if (spec?.[field] !== undefined) refusals.push({ field, message: `${field}: a cloud phone's size and folders are the vendor's, and cannot be asked for` });
		}
		if (spec?.mount !== undefined) refusals.push({ field: "mount", message: "mount: a cloud phone mounts no folder" });
		refusals.push(...checkGpu(spec?.gpu, this.capabilities()));
		return refusals;
	}

	// --- the API ---------------------------------------------------------------------------------------------------

	/** Words without the key, whatever the vendor echoed. */
	#clean(text: string): string {
		return text.replaceAll(this.#apiKey, "[the key]");
	}

	/** The API's client, with headers of one call's own beside the key. */
	#client(headers: Record<string, string> = {}): Rest {
		return rest({
			base: this.#baseUrl,
			headers: () => ({ Authorization: `Bearer ${this.#apiKey}`, Accept: "application/json", ...headers }),
			vendor: this.id,
			...(this.#fetch ? { fetch: this.#fetch } : {}),
			timeoutMs: this.#requestMs,
			timeout: this.#timeout,
		});
	}

	/**
	 * One request, bounded by ms (default requestMs) and by the caller's signal. A failure is `uncertain` when the
	 * service may have acted on the request all the same: no answer (lost, or cut off by its bound), or a 5xx other than
	 * phones_busy, the service's own word that nothing was made. A redirect is refused unfollowed, and is uncertain too:
	 * its answer is never read, and a 303 after a create is the usual answer to a POST.
	 */
	async #api(
		method: string,
		path: string,
		{ body, headers, signal, ms = this.#requestMs }: { body?: unknown; headers?: Record<string, string>; signal?: AbortSignal; ms?: number } = {},
	): Promise<Result<{ status: number; json: unknown }> & { uncertain?: boolean }> {
		const api = headers === undefined ? this.#rest : this.#client(headers);
		// Every answer is a value here, read below in the service's own words: what the client fails is no answer at all,
		// or a redirect it would not follow.
		const got = await api.call(method, api.url(path), { ...(body === undefined ? {} : { json: body }), timeoutMs: Math.max(1, Math.ceil(ms)), accept: () => true }, signal);
		if (!got.ok) {
			const words = this.#clean(got.error.message);
			if (got.error.code === "aborted") return failAs(got.error, words);
			// A redirect keeps the client's code and words: the API answered, though the answer is unknown.
			const code = got.error.redirect ? got.error.code : got.error.code === "timeout" ? "timeout" : "unreachable";
			return { ...failAs(got.error, words, code), uncertain: true };
		}
		const { status } = got.value;
		const text = decoder.decode(got.value.bytes);
		let json: unknown;
		try {
			json = text === "" ? undefined : JSON.parse(text);
		} catch {
			json = undefined;
		}
		if (status >= 200 && status < 300) return ok({ status, json });
		const answer = (typeof json === "object" && json !== null ? json : {}) as { error?: string; code?: string; retry_after_seconds?: number; session_limit?: number };
		const said = this.#clean(answer.error ?? (text.slice(0, 200) || STATUS_CODES[status] || "no words"));
		const where = `${method} ${path}`;
		if (status === 401) return fail("denied", `${where}: the phone harness refused the API key (401): ${said}`);
		if (status === 403) return fail("denied", `${where}: ${said} (403)`);
		if (answer.code === "phones_busy") {
			const retry = answer.retry_after_seconds;
			return fail("limit", `${where}: ${said}${typeof retry === "number" && Number.isFinite(retry) && retry > 0 ? `; try again in ${retry} s` : ""} (phones_busy)`);
		}
		if (answer.code === "session_limit") {
			const limit = answer.session_limit;
			const message = `${where}: ${said} (session_limit)`;
			if (typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0) return { ok: false, error: { code: "limit", message, sessionLimit: limit } };
			return fail("limit", message);
		}
		if (status === 404) return fail("not_found", `${where}: ${said} (404)`);
		const failed = vendorFail("phone-harness",`${where}: ${said} (${status}${answer.code ? `, ${answer.code}` : ""})`);
		// A 5xx is no refusal: a gateway may answer it for a request the service went on to act on.
		return status >= 500 ? { ...failed, uncertain: true } : failed;
	}

	async #session(id: string, signal?: AbortSignal, ms?: number): Promise<Result<Session>> {
		const got = await this.#api("GET", `/sessions/${encodeURIComponent(id)}`, { ...(signal ? { signal } : {}), ...(ms === undefined ? {} : { ms }) });
		if (!got.ok) return got.error.code === "not_found" ? { ok: false, error: { code: "gone", goneReason: "provider_deleted", message: `${id} has ended` } } : got;
		return sessionOf(got.value.json, `GET /sessions/${id}`);
	}

	/**
	 * DELETE of the phone. The service ends a session asynchronously, so the ledger forgets it only once its own GET is
	 * a 404. Until then its entry stays, marked released, and a second release of it answers ok.
	 */
	async #end(id: string): Promise<Result<void>> {
		this.#ending.add(id);
		const ended = await this.#api("DELETE", `/sessions/${encodeURIComponent(id)}`);
		if (!ended.ok && ended.error.code !== "not_found") return ended;
		let was: PhoneLedgerEntry | undefined;
		if (ended.ok) {
			const read = await this.#session(id);
			was = await this.#ledger.get(id);
			if (was && (read.ok || read.error.code !== "gone")) {
				const released = was.released ?? new Date(this.#now()).toISOString();
				for (let entry: PhoneLedgerEntry | undefined = was; entry; entry = await this.#ledger.get(id)) {
					if ((await this.#ledger.move({ kind: "mark-released", was: entry, entry: { ...entry, released: entry.released ?? released } })) !== false) break;
				}
				this.#dropLine(id);
				return ok(undefined);
			}
		} else if (this.#ledger.atomic) was = await this.#ledger.get(id);
		if (was || !this.#ledger.atomic) await this.#ledger.move({ kind: "forget", id, ...(was && { was }) });
		this.#dropLine(id);
		return ok(undefined);
	}

	/** Lets go of what is kept of the way to a phone, its unlock code too, once the ledger says it is let go or has no row. */
	#dropLine(id: string): void {
		for (const kept of [this.#marks, this.#renewed, this.#ending]) kept.delete(id);
	}

	/** A POST can answer after list expired its key. Claim cleanup only while nobody owns the still-live session. */
	async #endUnrecorded(entry: PhoneLedgerEntry): Promise<Result<void>> {
		const read = await this.#session(entry.id);
		if (!read.ok) return read.error.code === "gone" ? ok(undefined) : read;
		if (read.value.id !== entry.id) return vendorFail("phone-harness", `the service answered for a different phone while cleaning up ${entry.id}`);
		if (read.value.state !== "ready" && read.value.state !== "provisioning") return ok(undefined);
		const claimed = await this.#ledger.move({ kind: "claim-release", entry: { ...entry, released: new Date(this.#now()).toISOString() } });
		if (!claimed) return ok(undefined);
		this.#requests.end(entry.name);
		return this.#end(entry.id);
	}

	/**
	 * Forgets a phone the service ended: its request is spent first, so a retry of it is refused exists (endedWords),
	 * never a second POST /sessions, and then its entry goes.
	 */
	async #forget(entry: PhoneLedgerEntry): Promise<void> {
		this.#requests.end(entry.name);
		await this.#ledger.move({ kind: "forget", id: entry.id, was: entry });
		this.#dropLine(entry.id);
	}

	#deadlineOf(session: Session, fallback: number): string {
		return new Date(typeof session.expires_at === "number" && Number.isFinite(session.expires_at) ? session.expires_at * 1000 : fallback).toISOString();
	}

	// --- the provider ----------------------------------------------------------------------------------------------

	/**
	 * Makes a phone, once per request (provider.md, Idempotent create): context.requestId names it (computerNameFor) and
	 * gives the POST's Idempotency-Key. A request whose phone the ledger holds answers that phone once it is ready; one
	 * released is refused exists; a create of a request in flight here waits for the first (CreateRequests).
	 */
	create(spec: ComputerSpec, context: CreateContext): Promise<Result<CreatedComputer>> {
		return ledgerSafe(async () => {
			const request = context?.requestId;
			const scoped = serverRequestId(request, spec.labels?.[RUN_SERVER_LABEL]);
			if (scoped !== request) {
				// A recorded legacy create must keep its key and its original labels, even if its POST never landed.
				const key = requestKeyOf(request);
				const name = computerNameFor(request);
				const legacy = this.#requests.ended(name) ||
					(await this.#ledger.list()).some((one) => one.id === pendingId(key) || (ledgerRow(one).kind !== "pending" && one.name === name));
				if (legacy) {
					const { [RUN_SERVER_LABEL]: _, ...labels } = spec.labels!;
					spec = { ...spec, labels };
				} else {
					context = { ...context, requestId: scoped };
				}
			}
			const refusals = this.check(spec);
			return this.#requests.create(spec, context, {
				refuse: fail,
				...(refusals.length > 0 ? { refused: refusals.map(({ field, message }) => `${field}: ${message}`).join("; ") } : {}),
				make: (name) => this.#create(spec, name, requestKeyOf(context.requestId), context.signal),
			});
		});
	}

	/**
	 * The phone the ledger holds for a request, or undefined when it holds none: one whose create's answer was lost is
	 * asked for by its key first, and recorded when the service made it. One released, or ended, is refused exists; one
	 * of another spec is refused exists; one still starting is waited for, within readyMs.
	 */
	async #held(spec: ComputerSpec, name: string, requestKey: string, signal?: AbortSignal): Promise<Result<CreatedComputer> | undefined> {
		const entries = await this.#ledger.list();
		let entry = entries.find((one) => one.name === name && ledgerRow(one).kind !== "pending");
		const pending = entries.find((one) => one.id === pendingId(requestKey));
		if (entry === undefined && pending !== undefined) {
			const recovered = await this.#api("GET", `/sessions/requests/${requestKey}`);
			if (!recovered.ok) return recovered.error.code === "not_found" ? undefined : recovered;
			const session = sessionOf(recovered.value.json, `GET /sessions/requests/${requestKey}`);
			if (!session.ok) return session;
			// Claimed, never put over an entry another create recorded while the service answered: that one, and its release
			// marker, stand. One already forgotten was released and is gone.
			const found: PhoneLedgerEntry = { id: session.value.id, name, labels: { ...pending.labels }, image: pending.image, deadline: this.#deadlineOf(session.value, Date.parse(pending.deadline)) };
			const claimed = await this.#ledger.move({ kind: "claim-session", pending, entry: found });
			entry = !this.#ledger.atomic && claimed ? found : await this.#ledger.get(found.id);
			if (entry === undefined) return fail("exists", endedWords(name));
		}
		if (entry === undefined) return undefined;
		if (entry.released !== undefined || this.#now() >= Date.parse(entry.deadline)) return fail("exists", endedWords(name));
		const differ = phoneDiffer(spec, entry.labels, entry.image, "read back");
		if (differ.length > 0) return fail("exists", otherSpecWords(name, "was made", differ));
		// The same wait a fresh create makes, within readyMs; a phone that ended, or reached its deadline as it started, is
		// spent. One not ready in time is left to the create that made it, which ends it.
		const ready = await this.#ready(entry.id, this.#now(), signal);
		if (!ready.ok) return ready.error.code === "gone" ? fail("exists", endedWords(name)) : ready;
		if (this.#now() >= Date.parse(this.#deadlineOf(ready.value, Date.parse(entry.deadline)))) return fail("exists", endedWords(name));
		return ok({ id: entry.id, name });
	}

	/**
	 * Waits until the phone id is ready, within readyMs counted from `from`, each read bounded by what readyMs has left so
	 * a stalled one cannot hold the wait past it: the ready session, or why not. gone: the service ended the phone, or it
	 * did not start; timeout: readyMs passed; aborted: the signal fired.
	 */
	async #ready(id: string, from: number, signal?: AbortSignal): Promise<Result<Session>> {
		for (;;) {
			if (signal?.aborted) return fail("aborted", `create was aborted while the phone ${id} started`);
			const left = this.#readyMs - (this.#now() - from);
			const bound = Math.max(1, Math.min(this.#requestMs, left));
			const read = await this.#session(id, signal, bound);
			if (!read.ok && read.error.code === "timeout") {
				// A read cut off by its own bound (requestMs) while readyMs has time left is one slow answer, not the deadline:
				// ask again. Only a read bounded by what readyMs had left, or the check below, ends the wait.
				if (bound < left && this.#now() - from < this.#readyMs) {
					await this.#sleep(this.#pollMs);
					continue;
				}
				return fail("timeout", `the phone ${id} was not ready within ${this.#readyMs / 1000} s: ${read.error.message}`);
			}
			if (!read.ok) return fail(read.error.code, `the phone ${id} did not start: ${read.error.message}`);
			if (read.value.state === "ready") return read;
			if (read.value.state !== "provisioning") return fail("gone", `the phone ${id} did not start: ${this.#clean(read.value.error ?? read.value.state)}`);
			if (this.#now() - from >= this.#readyMs) return fail("timeout", `the phone ${id} was not ready within ${this.#readyMs / 1000} s`);
			await this.#sleep(this.#pollMs);
		}
	}

	attach(ref: { id: string } | { labels: Record<string, string> }, context: CallContext = {}): Promise<Result<AttachedComputer>> {
		return ledgerSafe(() => this.#attach(ref, context));
	}

	list(labels: Record<string, string>, context: CallContext = {}): Promise<Result<ComputerInfo[]>> {
		return ledgerSafe(() => this.#list(labels, context));
	}

	network(ref: ComputerRef, policy?: NetworkSpec): Promise<Result<NetworkPolicy>> {
		return ledgerSafe(() => this.#network(ref, policy));
	}

	release(ref: ComputerRef, how: ReleaseHow): Promise<Result<void>> {
		return ledgerSafe(() => this.#release(ref, how));
	}

	connect(ref: ComputerRef): Promise<Result<ComputerConnection>> {
		return ledgerSafe(() => this.#connect(ref));
	}

	/**
	 * The live view: phoned's screen.watch on a connection of the watch's own (daemonWatch), JPEG frames at most
	 * PHONE_FRAME_WIDTH wide unless the caller asks a width, from the phone's screenshot. Upright with no rotation of
	 * ours: the screenshot gives the display in its current orientation, and input taps and swipes take that same space,
	 * so each frame's width and height come from its own screenshot, never from wm size.
	 */
	watch(ref: ComputerRef, handlers: ScreenWatchHandlers, options?: WatchOptions): Promise<Result<ScreenWatch>> {
		return daemonWatch(this, ref, handlers, { ...options, maxWidth: options?.maxWidth ?? PHONE_FRAME_WIDTH });
	}

	async #create(spec: ComputerSpec, name: string, requestKey: string, signal?: AbortSignal): Promise<Result<CreatedComputer>> {
		if (signal?.aborted) return fail("aborted", "create was aborted before the phone harness was asked");
		// An APK not there, or not its pin, would fail the connect of a phone billed by the minute: none is rented for it.
		for (const pin of this.#apks) {
			const apk = await this.#apk(pin);
			if (!apk.ok) return fail(apk.error.code, `${apk.error.message}: no phone was rented`);
		}
		const looked = this.#now();
		const body = { platform: "android", kind: "emulator", timeout_seconds: Math.ceil(runLifetimeMs(spec) / 1000) };
		// The key goes into the ledger before the POST: whatever answers are lost, list() can find the phone by it. It is
		// claimed, never put over another's: a create of the request in another provider on the same ledger (another
		// process) holds the request's spec there, and one of another spec is refused before it can POST the same key.
		// One of the same spec waits for that create's phone (#held finds it by the key, and never ends it): only the
		// create that holds the claim owns the phone, to end it if it gives up. A claim older than any create's POST and
		// its recovery (readyMs and twice requestMs from this look) is one whose create ended unrecorded: this one sends.
		const pending = pendingId(requestKey);
		const stale = looked + this.#readyMs + 2 * this.#requestMs;
		let claimed: PhoneLedgerEntry;
		for (;;) {
			const held = await this.#held(spec, name, requestKey, signal);
			if (held !== undefined) return held;
			const entry = { id: pending, name, labels: { ...(spec.labels ?? {}) }, image: spec.image, deadline: new Date(this.#now() + runLifetimeMs(spec)).toISOString(), request: requestKey };
			if (await this.#ledger.move({ kind: "claim-request", entry })) {
				claimed = entry;
				break;
			}
			const other = await this.#ledger.get(pending);
			// Gone since: that create has ended, with a phone or none; look again.
			if (other === undefined) continue;
			const differ = phoneDiffer(spec, other.labels, other.image, "in flight");
			if (differ.length > 0) return fail("exists", otherSpecWords(name, "is being made", differ));
			if (this.#claimed.has(requestKey) || this.#now() >= stale) {
				claimed = other;
				break;
			}
			if (signal?.aborted) return fail("aborted", `create was aborted while another create of this request made ${name}`);
			await this.#sleep(this.#pollMs);
		}
		this.#claimed.add(requestKey);
		const from = this.#now();
		const posted = await this.#api("POST", "/sessions", { body, headers: { "Idempotency-Key": requestKey }, ...(signal ? { signal } : {}) });
		const cancelled = !posted.ok && posted.error.code === "aborted";
		let first = posted.ok ? sessionOf(posted.value.json, "POST /sessions") : undefined;
		// Only a refusal (a 4xx, or phones_busy) says nothing was made. No answer, a cancel, a 5xx, a redirect, or a 2xx
		// with no session in it leaves the request uncertain: the service may have made the phone.
		const uncertain = posted.ok ? !first?.ok : posted.uncertain === true || cancelled;
		if (uncertain) {
			// Ask by its key, never POST again, before the key is forgotten. The ask is create's own, not under the
			// caller's signal, which may have fired; a phone it finds is recorded, and ended below if create was cancelled.
			const why = !posted.ok ? posted.error.message : `POST /sessions answered ${posted.value.status} with no session (${first?.ok === false ? first.error.message : "no words"})`;
			const kept = "the ledger keeps the request's key, so list() finds the phone if it was made";
			const recovered = await this.#api("GET", `/sessions/requests/${requestKey}`);
			if (!recovered.ok) return fail(cancelled ? "aborted" : "vendor",`${why}; and the service has no session for the request: ${recovered.error.message}; ${kept}`);
			first = sessionOf(recovered.value.json, `GET /sessions/requests/${requestKey}`);
			if (!first.ok) return fail(cancelled ? "aborted" : "vendor",`${why}; and its recovery answered no session: ${first.error.message}; ${kept}`);
		} else if (!posted.ok) {
			// The phone harness refused the request: nothing was made, and the key is forgotten.
			await this.#ledger.move({ kind: "forget", id: pending, was: claimed });
			this.#claimed.delete(requestKey);
			return posted;
		}
		if (first === undefined || !first.ok) return vendorFail("phone-harness","POST /sessions answered no session");
		const id = first.value.id;
		/** A ledger write about the phone, or the phone ended in words: a phone its ledger cannot record would bill unseen. */
		const record = async <T>(write: () => T | Promise<T>): Promise<Result<T>> => {
			try {
				return ok(await write());
			} catch (error) {
				// Ended at once, by the API alone: the ledger has just failed.
				const ended = await this.#api("DELETE", `/sessions/${encodeURIComponent(id)}`);
				const after = ended.ok || ended.error.code === "not_found" ? "the phone was ended" : `the phone ${id} could not be ended (${ended.error.message})`;
				return vendorFail("phone-harness",`${error instanceof Error ? error.message : String(error)}; ${after}`);
			}
		};
		const named = await record(async () => {
			const entry = { id, name, labels: { ...(spec.labels ?? {}) }, image: spec.image, deadline: this.#deadlineOf(first.value, from + runLifetimeMs(spec)) };
			const recorded = await this.#ledger.move({ kind: "record-session", pending: claimed, entry });
			this.#claimed.delete(requestKey);
			return { entry, recorded };
		});
		if (!named.ok) return named;
		if (this.#ledger.atomic) {
			let current: PhoneLedgerEntry | undefined;
			let retried = false;
			try {
				current = await this.#ledger.get(id);
			} catch {
				// Like the recovery GET, create retries once immediately under its own bounds, independent of the caller's signal.
				retried = true;
				const unverified = () => vendorFail("phone-harness", `could not verify the assigned phone ${id}: the ledger row was left for cleanup and the vendor timeout bounds its lifetime`);
				try {
					current = await this.#ledger.get(id);
				} catch {
					return unverified();
				}
				if (current && current.released === undefined && (current.id !== id || current.name !== name || phoneDiffer(spec, current.labels, current.image, "read back").length > 0)) {
					return unverified();
				}
			}
			if (current === undefined && (retried || named.value.recorded === false)) {
				const ended = await this.#endUnrecorded(named.value.entry);
				if (retried) {
					if (!ended.ok) return fail(ended.error.code, `could not clean up the phone ${id}: ${ended.error.message}`);
					return fail("exists", `the ledger no longer showed the phone ${id} for this create`);
				}
				if (!ended.ok) return ended;
			}
			if (current === undefined || current.released !== undefined) return fail("exists", endedWords(name));
		}
		const ended = async (code: ComputerErrorCode, words: string) => {
			// A phone create gave up on: its request is spent, as one released.
			this.#requests.end(name);
			const gone = await this.#end(id);
			return fail(code, `${words}; ${gone.ok ? "it was ended" : `it could not be ended (${gone.error.message})`}`);
		};
		if (cancelled) return ended("aborted", `create was aborted during POST /sessions, after the service made the phone ${id}`);
		const ready = await this.#ready(id, from, signal);
		if (!ready.ok) return ended(ready.error.code === "gone" ? "vendor" : ready.error.code, ready.error.message);
		const session = ready.value;
		const deadline = this.#deadlineOf(session, from + runLifetimeMs(spec));
		// The entry as kept now: a create of the same request on another provider may have answered this phone while it
		// started (#held), and its caller released it. That release stands: never written over, and the phone not answered.
		let released = false;
		const kept = await record(async () => {
			const now = await this.#ledger.get(id);
			if (now === undefined || now.released !== undefined) {
				released = true;
				return;
			}
			if ((await this.#ledger.move({
				kind: "refresh-session",
				was: now,
				entry: { ...now, id, name, labels: { ...(spec.labels ?? {}) }, image: spec.image, deadline },
			})) === false) {
				const current = await this.#ledger.get(id);
				released = current === undefined || current.released !== undefined;
			}
		});
		if (!kept.ok) return kept;
		if (released) return fail("exists", endedWords(name));
		const took = this.#now() - from;
		if (this.#now() >= Date.parse(deadline)) {
			return ended("timeout", `the phone ${id}'s lifetime of ${runLifetimeMs(spec) / 1000} s ended before it was ready (it took ${Math.round(took / 100) / 10} s)`);
		}
		return ok({ id, name });
	}

	async #attach(ref: { id: string } | { labels: Record<string, string> }, { signal }: CallContext = {}): Promise<Result<AttachedComputer>> {
		let entry: PhoneLedgerEntry | undefined;
		if ("id" in ref) {
			entry = await this.#ledger.get(ref.id);
			if (entry === undefined) return fail("not_found", `${ref.id} is not a phone this provider made`);
			if (entry.released !== undefined) return fail("not_found", `${ref.id} was released, and the service is ending it`);
		} else {
			// A pending entry is a create not answered yet, not a phone: list() adopts it once its phone is seen. A released
			// one is ending.
			const found = (await this.#ledger.list()).filter((one) => ledgerRow(one).kind === "active" && carries(one.labels, ref.labels));
			if (found.length === 0) return fail("not_found", `no phone of this provider carries the labels ${show(ref.labels)}`);
			if (found.length > 1) return fail("invalid", `${found.length} phones of this provider (${found.map((one) => one.id).join(", ")}) carry the labels ${show(ref.labels)}: attach takes one`);
			entry = found[0];
		}
		const id = (entry as PhoneLedgerEntry).id;
		const session = await this.#session(id, signal);
		if (!session.ok) {
			if (session.error.code === "gone") await this.#forget(entry as PhoneLedgerEntry);
			return session;
		}
		if (session.value.state !== "ready" && session.value.state !== "provisioning") return notReady(id, session.value.state);
		const deadline = new Date(this.#deadlineOf(session.value, Date.parse((entry as PhoneLedgerEntry).deadline)));
		return ok({ id, name: (entry as PhoneLedgerEntry).name, spec: { image: (entry as PhoneLedgerEntry).image, user: SHELL_USER, network: "open", deadline, kind: "android" } });
	}

	/**
	 * Settings' test: one GET /sessions, the account's sessions joined to the ledger, and a GET of any phone of the
	 * ledger the listing leaves out. It rents nothing.
	 */
	async testConnection(context: CallContext = {}): Promise<Result<{ detail: string }>> {
		return listTested("Phone harness", await this.list({}, context));
	}

	/** The account's prepaid credit: one GET /me. Below zero is an answer too: a session may end past the last cent. */
	async credit({ signal }: CallContext = {}): Promise<Result<{ cents: number }>> {
		const got = await this.#api("GET", "/me", signal ? { signal } : {});
		if (!got.ok) return got;
		const cents = (got.value.json as { balance_cents?: unknown } | null | undefined)?.balance_cents;
		// The answer holds the account's own details, so none of it is in the words.
		if (typeof cents !== "number" || !Number.isFinite(cents)) return vendorFail("phone-harness", "GET /me answered no balance_cents");
		return ok({ cents: Math.floor(cents) });
	}

	/**
	 * Whether the service has ended the phone: its own GET is a 404. It answers a delete while the phone still closes. The
	 * ledger forgets a released phone only once the service said that 404 (#end), so one it no longer names isn't asked after.
	 */
	async gone(ref: ComputerRef, { signal }: CallContext = {}): Promise<Result<boolean>> {
		if (signal?.aborted) return fail("aborted", "the phone harness was not asked");
		if (!(await this.#ledger.get(ref.id))) return ok(true);
		const read = await this.#session(ref.id, signal);
		if (read.ok) return ok(false);
		return read.error.code === "gone" ? ok(true) : read;
	}

	async #list(labels: Record<string, string>, { signal }: CallContext = {}): Promise<Result<ComputerInfo[]>> {
		// The ledger is read before the account's sessions: a phone whose entry is read was made before the GET, so it is
		// in its answer unless it is gone. An entry a create writes later is not seen by this list, and so not forgotten.
		const entries = await this.#ledger.list();
		const got = await this.#api("GET", "/sessions", signal ? { signal } : {});
		if (!got.ok) return got;
		if (!Array.isArray(got.value.json)) return vendorFail("phone-harness",`GET /sessions answered ${show(got.value.json).slice(0, 200)}, not a list`);
		const live = new Map<string, Session>();
		for (const one of got.value.json) {
			const session = sessionOf(one, "GET /sessions");
			if (session.ok) live.set(session.value.id, session.value);
		}
		const out: ComputerInfo[] = [];
		for (const listed of entries) {
			let row = ledgerRow(listed);
			if (row.kind === "pending") {
				const request = row.request;
				// A create not answered yet: its phone is the account's session whose request_key is exactly its key.
				const made = [...live.values()].find((session) => session.request_key === request);
				if (made === undefined) {
					// Still being made, or never made: after its deadline nothing of it can be alive, and it is forgotten.
					if (this.#now() > Date.parse(listed.deadline)) await this.#ledger.move({ kind: "forget", id: listed.id, was: listed });
					continue;
				}
				if (entries.some((one) => one.id === made.id)) {
					// create has put the session's own entry and not yet removed its key: that entry is the phone, listed
					// in its turn (and kept as it is, released or not), and the key is only dropped.
					await this.#ledger.move({ kind: "forget", id: listed.id, was: listed });
					continue;
				}
				const entry = { id: made.id, name: listed.name, labels: { ...listed.labels }, image: listed.image, deadline: this.#deadlineOf(made, Date.parse(listed.deadline)) };
				await this.#ledger.move({ kind: "record-session", pending: listed, entry });
				const current = this.#ledger.atomic ? await this.#ledger.get(entry.id) : entry;
				if (!current) continue;
				row = ledgerRow(current);
			}
			const { entry } = row;
			if (row.kind === "released") {
				// Released, and being ended: never listed. Forgotten once the listing leaves it out and its own GET is a 404,
				// or once its deadline has passed.
				if (this.#now() > Date.parse(entry.deadline)) await this.#forget(entry);
				else if (!live.has(entry.id)) {
					const read = await this.#session(entry.id, signal);
					if (!read.ok && read.error.code === "gone") await this.#forget(entry);
				}
				continue;
			}
			let session = live.get(entry.id);
			if (session === undefined) {
				// Not in the listing: its own GET says whether the service ended it (404), and only then is it forgotten.
				const read = await this.#session(entry.id, signal);
				if (!read.ok && read.error.code === "gone") {
					await this.#forget(entry);
					continue;
				}
				if (!read.ok) return read;
				session = read.value;
			}
			if (!carries(entry.labels, labels) || out.some((info) => info.ref.id === entry.id)) continue;
			out.push({
				ref: { id: entry.id, name: entry.name },
				labels: { ...entry.labels },
				deadline: new Date(this.#deadlineOf(session, Date.parse(entry.deadline))),
				state: session.state === "ready" || session.state === "provisioning" ? "running" : "stopped",
				network: "open",
			});
		}
		return ok(out);
	}

	async #network(ref: ComputerRef, policy?: NetworkSpec): Promise<Result<NetworkPolicy>> {
		const entry = await this.#ledger.get(ref.id);
		if (entry === undefined) return fail("not_found", `${ref.id} is not a phone this provider made`);
		if (entry.released !== undefined) return fail("not_found", `${ref.id} was released, and the service is ending it`);
		if (policy === undefined || policy === "open") return ok("open");
		return fail("refused", `network ${show(policy)}: a cloud phone's network is open, and it cannot be closed or narrowed`);
	}

	async #release(ref: ComputerRef, how: ReleaseHow): Promise<Result<void>> {
		if (how === "stop") return fail("unsupported", "a cloud phone has no stop: release it with delete, which ends the session");
		if (how !== "delete") return fail("unsupported", `a cloud phone is kept for no agent (the phone harness declares no persistence), so release ${JSON.stringify(how)} is refused and the phone is left as it is: release it with delete`);
		const entry = await this.#ledger.get(ref.id);
		// A released phone's request is spent: the same request id again is refused, never made a second time.
		if (entry !== undefined) {
			this.#requests.end(entry.name);
			if (this.#ledger.atomic) {
				// An older writer could crash with both rows present. Retire the request before forgetting its phone.
				const paired = (await this.#ledger.list()).map(ledgerRow).filter((row) =>
					row.kind === "pending" && row.entry.id === pendingId(row.request) && row.entry.name === entry.name &&
					/^[a-f0-9]{64}$/.test(row.request) && entry.name === `computer-${row.request.slice(0, 12)}`,
				);
				if (paired.length === 1) {
					const pending = paired[0]!.entry;
					await this.#ledger.move({ kind: "forget", id: pending.id, was: pending });
				}
			}
		}
		if (entry?.released !== undefined) {
			// Released already, and the service may still be ending it: ok. Its own GET says whether it is gone, and then it is
			// forgotten; a phone the service still holds running is sent its DELETE again.
			const read = await this.#session(ref.id);
			if (!read.ok && read.error.code === "gone") {
				await this.#ledger.move({ kind: "forget", id: ref.id, was: entry });
				this.#dropLine(ref.id);
				return ok(undefined);
			}
			if (!read.ok) return read;
			return read.value.state === "ready" || read.value.state === "provisioning" ? this.#end(ref.id) : ok(undefined);
		}
		if (entry === undefined) {
			// Not this provider's to end. Its own GET tells a phone already gone (ok, as release is idempotent) from another
			// session on the account, which is refused and never sent a DELETE.
			const read = await this.#session(ref.id);
			if (!read.ok) return read.error.code === "gone" ? ok(undefined) : read;
			return fail("not_found", `${ref.id} is not a phone this provider made: it is not ended`);
		}
		return this.#end(ref.id);
	}

	/**
	 * The adb server's transport id of the phone at endpoint, from host:devices-l, once it is a device: a connected
	 * phone may show as offline for a moment first. `listed` in place of an id: the list was read each time and never
	 * showed it as a device. A list that can't be read is an error, and says nothing of the connection.
	 */
	async #transportOf(endpoint: string): Promise<Result<{ id: string } | { listed: string }>> {
		let last = "not listed";
		for (let tries = 0; tries < 10; tries++) {
			if (tries > 0) await this.#sleep(500);
			const listed = await this.#adb.server("host:devices-l", { timeoutMs: ADB_TIMEOUT_MS });
			if (!listed.ok) return listed;
			const line = listed.value.split("\n").find((one) => one.trim().split(/\s+/)[0] === endpoint);
			const state = line?.trim().split(/\s+/)[1];
			const id = /\btransport_id:(\d+)\b/.exec(line ?? "")?.[1];
			if (state === "device" && id !== undefined) return ok({ id });
			last = state ?? "not listed";
		}
		return ok({ listed: last });
	}

	async #connect(ref: ComputerRef): Promise<Result<ComputerConnection>> {
		const entry = await this.#ledger.get(ref.id);
		if (entry === undefined) return fail("not_found", `${ref.id} is not a phone this provider made`);
		if (entry.released !== undefined) return fail("not_found", `${ref.id} was released, and the service is ending it`);
		const session = await this.#session(ref.id);
		if (!session.ok) return session;
		if (session.value.state !== "ready") return notReady(ref.id, session.value.state);
		let given = this.#renewed.get(ref.id) ?? session.value.adb;
		// A phone whose adb renewLine closed is never opened again from here: once is all it does.
		if (!(given?.host && given.port && given.code) && !this.#renewed.has(ref.id)) {
			const asked = await this.#api("POST", `/sessions/${encodeURIComponent(ref.id)}/adb`);
			if (!asked.ok) return asked;
			given = asked.value.json as Session["adb"];
		}
		const link = linkOf(given);
		if (link === undefined) return vendorFail("phone-harness",`the phone harness gave ${ref.id} no adb link this provider can use (a host, a port and an unlock code)`);
		const { host, port, code } = link;
		// The endpoint and the code never reach an argv: the endpoint goes to the adb server over its socket, the unlock as
		// a shell service on a socket the server bound to the phone, and every spawned adb names the phone by its transport id.
		const named = `${host}:${port}`;
		const resolving = this.#addresses.get(named) ?? this.#adb.resolve?.(host) ?? Promise.resolve(ok(host));
		this.#addresses.set(named, resolving);
		const address = await resolving;
		if (!address.ok) {
			if (this.#addresses.get(named) === resolving) this.#addresses.delete(named);
			return address;
		}
		const endpoint = `${address.value}:${port}`;
		const server = (service: string) => this.#adb.server(service, { timeoutMs: ADB_TIMEOUT_MS });
		const onPhone = (service: string, id: string) => this.#adb.server(service, { timeoutMs: ADB_TIMEOUT_MS, transport: id });
		// The adb server keeps one transport per endpoint, and a second connect reuses it ("already connected"): every
		// connection to the phone holds it, and only the last to let go disconnects it (live run 4). The count and the
		// disconnect are one critical section:
		// - a disconnect still on its way is waited for first, so this connect never reuses a transport it is dropping, and
		//   so is a stop of the adb server, which would take this connect's transport with it;
		// - the hold is taken before host:connect, with no await in between, so a last release meanwhile sees this holder
		//   and keeps the transport.
		while (this.#leaving.has(endpoint) || this.#stopping) await (this.#leaving.get(endpoint) ?? this.#stopping);
		this.#holders.set(endpoint, (this.#holders.get(endpoint) ?? 0) + 1);
		this.#addresses.set(named, resolving);
		let held = true;
		const release = async () => {
			if (!held) return;
			held = false;
			const left = (this.#holders.get(endpoint) ?? 1) - 1;
			if (left > 0) return void this.#holders.set(endpoint, left);
			this.#holders.delete(endpoint);
			if (this.#addresses.get(named) === resolving) this.#addresses.delete(named);
			// The phone's phoned goes with its last holder, in the same critical section: a connect after this starts its own.
			const daemon = this.#daemons.get(endpoint);
			this.#daemons.delete(endpoint);
			const leaving: Promise<unknown> = (async () => {
				const started = await daemon;
				if (started?.ok) await started.value.end();
			})()
				.then(() => server(`host:disconnect:${endpoint}`))
				.catch(() => undefined)
				.finally(() => {
					if (this.#leaving.get(endpoint) === leaving) this.#leaving.delete(endpoint);
				});
			this.#leaving.set(endpoint, leaving);
			await leaving;
			if (this.#holders.size === 0 && this.#leaving.size === 0 && this.#adb.stop) {
				this.#stopping ??= this.#adb.stop({ timeoutMs: ADB_TIMEOUT_MS }).catch(() => undefined).finally(() => (this.#stopping = undefined));
			}
			await this.#stopping;
		};
		const letGo = async <T>(failed: Result<T>): Promise<Result<T>> => {
			await release();
			return failed;
		};
		// A failed connect lets its hold go: it drops the transport only when no other connection holds it.
		let connected = await server(`host:connect:${endpoint}`);
		if (!connected.ok) return letGo(connected);
		let said = connected.value.trim();
		// adb's answer names the endpoint, so none of it is passed on: the error is the provider's own words.
		const reached = (words: string) => words.includes("connected") && !/cannot|failed|unable/i.test(words);
		const unreached = () => letGo(refusedBy("connection", `adb could not reach the phone of ${ref.id}: the adb server could not connect to its adb endpoint`));
		if (!reached(said)) return unreached();
		let transport = await this.#transportOf(endpoint);
		const silent = this.#silent.delete(endpoint);
		if (transport.ok && (silent || !("id" in transport.value)) && said.startsWith("already")) {
			// The adb server kept a transport whose connection died: it answers "already connected" and never lists it as a
			// device again. No holder can use it, so it is dropped and made anew, once.
			await server(`host:disconnect:${endpoint}`);
			connected = await server(`host:connect:${endpoint}`);
			if (!connected.ok) return letGo(connected);
			said = connected.value.trim();
			if (!reached(said)) return unreached();
			transport = await this.#transportOf(endpoint);
		}
		if (!transport.ok) return letGo(transport);
		if (!("id" in transport.value)) return letGo(refusedBy("device", `adb connected to the phone, and the adb server still lists it as ${transport.value.listed}, not a device`));
		const { id } = transport.value;
		const adb: AdbRun = (args, { timeoutMs = ADB_TIMEOUT_MS, signal } = {}) => this.#adb.run(["-t", id, ...args], { timeoutMs, ...(signal ? { signal } : {}) });
		// Ask first: the vendor's lock is per TCP connection, so a transport another connection unlocked answers at once,
		// and an `unlock` on it would reach the phone's own sh ("unlock: inaccessible or not found", live run 4).
		const asked = await onPhone("shell:echo ph-ok", id);
		if (!asked.ok) return letGo(asked);
		if (!asked.value.includes("ph-ok")) {
			if (!/^locked\b/.test(asked.value.trim())) return letGo(vendorFail("phone-harness",`the phone of ${ref.id} answered neither ph-ok nor locked`));
			// The vendor's unlock is the shell command `unlock <code>`, once per connection (docs, guides/connect-adb): the
			// shell service's own string, sent over the adb server's socket bound to the phone, so no argv holds the code.
			// Probe 1 (2026-11-08) showed it live: "unlocked", and getprop answered after it.
			const unlocked = await onPhone(`shell:unlock ${code}`, id);
			if (!unlocked.ok) return letGo(unlocked);
			// Another connect may have unlocked the transport meanwhile: the probe below is the judge, the answer only words.
			const probe = await adb(["shell", "echo ph-ok"]);
			if (!probe.ok) return letGo(probe);
			if (!probe.value.stdout.toString("utf8").includes("ph-ok")) {
				// The vendor's answer ("wrong code") may echo the code, more than once, or an endpoint: all are taken out.
				const words = redactWords(unlocked.value.trim().split("\n")[0].replaceAll(code, "[code]"));
				return letGo(refusedBy("locked",/\bunlocked\b/.test(unlocked.value) ? `the phone of ${ref.id} stayed locked after its unlock code` : `the phone of ${ref.id} refused its unlock code: ${words}`));
			}
		}
		// Before anything is put or started there: a port is another phone's once its session ends.
		const read = await onPhone(PHONE_MARK, id);
		const mark = read.ok ? markOf(read.value) : undefined;
		const first = this.#marks.get(ref.id);
		if (first === undefined) this.#marks.set(ref.id, { mark, host });
		else if (first.mark !== undefined && mark === undefined) return letGo(vendorFail("phone-harness", "the phone does not say whether it is the one this connection was to"));
		else if (first.mark !== undefined && mark !== first.mark) return letGo({ ok: false, error: { code: "vendor", vendor: "phone-harness", message: "the phone is not the one this connection was to, or it started again", standing: "failed" } });
		let started = this.#daemons.get(endpoint);
		if (started === undefined) {
			const starting: Promise<Result<Phoned>> = this.#startPhoned(endpoint, id, adb, onPhone, () => {
				// phoned ended on its own (the phone killed it, or it failed): the next connect starts another, once this start
				// is done, so its pid is kept before that start waits on it.
				void starting.then(() => {
					if (this.#daemons.get(endpoint) === starting) this.#daemons.delete(endpoint);
				});
			});
			started = starting;
			this.#daemons.set(endpoint, starting);
		}
		const daemon = await started;
		if (!daemon.ok) {
			if (this.#daemons.get(endpoint) === started) this.#daemons.delete(endpoint);
			return letGo(daemon);
		}
		const { hello } = daemon.value;
		if (hello.version !== this.#daemonVersion) return letGo(fail("refused", `hello: the daemon reports version ${hello.version}, expected ${this.#daemonVersion}`));
		const problem = helloProblem(hello.protocol, "provider");
		if (problem) return letGo(fail("refused", `hello: phoned ${problem}`));
		const client = new PhoneClient(daemon.value.client, release);
		return ok({ client, hello, close: () => client.closed(), endedBy: daemon.value.endedBy });
	}

	/**
	 * DELETE and then POST of the phone's adb access, the vendor's own way to turn it off and on again (docs,
	 * guides/connect-adb): the session goes on, and every connection to it ends. Its errors are in fixed words, since the
	 * API's name the session.
	 */
	async renewLine(ref: ComputerRef, context: CallContext = {}): Promise<Result<void>> {
		return ledgerSafe(async () => {
			const { signal } = context;
			const known = this.#marks.get(ref.id);
			if (known?.mark === undefined) return fail("refused", "nothing kept of the phone says which one it is, so it gets no new way in");
			// A phone let go meanwhile has nothing kept of it any more (dropLine), and nothing is kept again.
			const dropped = () => this.#marks.get(ref.id) !== known;
			const keep = (link: AdbLink | undefined) => void (dropped() || this.#renewed.set(ref.id, link));
			const over = async () => signal?.aborted === true || this.#ending.has(ref.id) || (await this.#ledger.get(ref.id))?.released !== undefined || dropped();
			if ((await this.#ledger.get(ref.id)) === undefined || (await over())) return fail("aborted", "the phone is let go");
			const session = await this.#session(ref.id, signal);
			if (!session.ok) return session;
			if (session.value.state !== "ready") return notReady(ref.id, session.value.state);
			if (await over()) return fail("aborted", "the phone is let go");
			const path = `/sessions/${encodeURIComponent(ref.id)}/adb`;
			const off = await this.#api("DELETE", path, signal ? { signal } : {});
			// Not known to be off: what the session still says of it is all there is, and no POST may follow.
			if (!off.ok) {
				if (off.uncertain || off.error.code === "aborted") keep(undefined);
				return failAs(off.error, "the phone harness did not turn the phone's adb off");
			}
			keep(undefined);
			if (await over()) return fail("aborted", "the phone is let go");
			const on = await this.#api("POST", path, signal ? { signal } : {});
			const none = (why: string): Result<never> => ({ ok: false, error: { code: "vendor", vendor: "phone-harness", message: `the phone's adb is off, and ${why}`, standing: "failed" } });
			if (!on.ok) return none("the phone harness did not turn it on again");
			const given = on.value.json as (Session["adb"] & { enabled?: unknown; transport?: unknown }) | undefined;
			const link = linkOf(given);
			if (link === undefined || given?.enabled !== true || given.transport !== "adb" || link.host !== known.host) return none("what the phone harness gave for it is no adb link of this phone");
			if (dropped()) return fail("aborted", "the phone is let go");
			keep(link);
			return ok(undefined);
		});
	}

	/** A file the provider puts on its phones, and its sha256, read once; not_found in the words missing gives. */
	#fileAt(path: string, missing: (why: string) => string): Promise<Result<PhoneFile>> {
		let read = this.#files.get(path);
		if (read === undefined) {
			read = readFile(path).then(
				(bytes) => ok({ path, sha256: createHash("sha256").update(bytes).digest("hex") }),
				(error: NodeJS.ErrnoException) => {
					this.#files.delete(path);
					return fail("not_found", missing(error.code ?? error.message));
				},
			);
			this.#files.set(path, read);
		}
		return read;
	}

	/**
	 * Puts file on the phone at remote, a name that holds its sha256, only when the phone lacks it there: pushed beside
	 * that name and then moved to it, so a file of that name is always whole. what names it in the errors.
	 */
	async #place(transport: string, adb: AdbRun, onPhone: OnPhone, file: PhoneFile, remote: string, what: string): Promise<Result<void>> {
		const have = await onPhone(`shell:sha256sum ${remote} 2>/dev/null`, transport);
		if (!have.ok) return have;
		if (have.value.startsWith(file.sha256)) return ok(undefined);
		const pushed = await adb(["push", file.path, `${remote}.part`], { timeoutMs: PUSH_TIMEOUT_MS });
		if (!pushed.ok) return pushed;
		if (pushed.value.exitCode !== 0) return vendorFail("phone-harness", `adb push of ${what} to the phone failed: ${redactWords(pushed.value.stderr.trim().split("\n")[0] || `exit code ${pushed.value.exitCode}`)}`);
		// Checked before it takes its name: a file under that name is always whole.
		const landed = await onPhone(`shell:sha256sum ${remote}.part`, transport);
		if (!landed.ok) return landed;
		if (!landed.value.startsWith(file.sha256)) return vendorFail("phone-harness", `${what} reached the phone changed: its sha256 there is not the file's (${redactWords(landed.value.trim().split("\n")[0] ?? "")})`);
		const moved = await onPhone(`shell:mv ${remote}.part ${remote} && echo moved`, transport);
		if (!moved.ok) return moved;
		if (moved.value.trim() !== "moved") return vendorFail("phone-harness", `${what} could not be put in place on the phone: ${redactWords(moved.value.trim().split("\n")[0] ?? "")}`);
		return ok(undefined);
	}

	/** An APK of the apks option, read once it matches, held to its pin: not_found when it is not there, refused when its
	 *  bytes' sha256 is not the pinned one, and then read again next time, so the right file put there since is taken. */
	async #apk({ path, sha256 }: PinnedApk): Promise<Result<PhoneFile>> {
		const what = `the APK ${basename(path)}`;
		const file = await this.#fileAt(path, (why) => `${what} is not at ${path} (${why})`);
		if (!file.ok || file.value.sha256 === sha256) return file;
		this.#files.delete(path);
		return fail("refused", `${what} at ${path} is not the one pinned: its sha256 is ${file.value.sha256}, not ${sha256}`);
	}

	/**
	 * The apks option's APKs, each held to its pin, put on the phone like phoned's jar and installed there with
	 * `pm install -r`, once per phone: a marker beside it on the phone (<apk>.installed) says that phone installed those
	 * bytes, so a later connect, which starts phoned afresh, installs nothing again.
	 */
	async #install(transport: string, adb: AdbRun, onPhone: OnPhone): Promise<Result<void>> {
		for (const pin of this.#apks) {
			const what = `the APK ${basename(pin.path)}`;
			const apk = await this.#apk(pin);
			if (!apk.ok) return apk;
			const remote = `${PHONE_TMP}/apk-${apk.value.sha256.slice(0, 16)}.apk`;
			const done = await onPhone(`shell:test -e ${remote}.installed && echo installed`, transport);
			if (!done.ok) return done;
			if (done.value.trim() === "installed") continue;
			const placed = await this.#place(transport, adb, onPhone, apk.value, remote, what);
			if (!placed.ok) return placed;
			const installed = await onPhone(`shell:pm install -r ${remote} 2>&1`, transport);
			if (!installed.ok) return installed;
			// pm says Success on a line of its own, else Failure [INSTALL_FAILED_…: why].
			if (!/^Success$/m.test(installed.value)) {
				const said = installed.value.split("\n").find((line) => /Failure|Error|Exception/.test(line)) ?? installed.value.trim().split("\n")[0] ?? "";
				return vendorFail("phone-harness", `${what} did not install on the phone: ${redactWords(said.trim()) || "pm install answered nothing"}`);
			}
			const marked = await onPhone(`shell:touch ${remote}.installed && echo marked`, transport);
			if (!marked.ok) return marked;
			if (marked.value.trim() !== "marked") return vendorFail("phone-harness", `${what} installed, and its marker could not be written on the phone: ${redactWords(marked.value.trim().split("\n")[0] ?? "")}`);
		}
		return ok(undefined);
	}

	/**
	 * Starts phoned on the phone and says hello, after installing the apks option's APKs. The jar goes to the phone under
	 * its sha256 (#place). phoned runs as the shell user through app_process (scrcpy's way in), on adb's exec: service,
	 * whose socket carries its stdin and stdout raw; its stderr goes to a log beside the jar. It starts once the
	 * endpoint's last phoned is gone (#lastGone), and its pid is kept for the next start's wait.
	 */
	async #startPhoned(endpoint: string, transport: string, adb: AdbRun, onPhone: OnPhone, ended: () => void): Promise<Result<Phoned>> {
		const installed = await this.#install(transport, adb, onPhone);
		if (!installed.ok) return installed;
		const jar = await this.#fileAt(this.#phonedPath, (why) => `phoned, the phone's driver, is not at ${this.#phonedPath} (${why}): build it with npm run build:phoned, or give the provider's phoned option`);
		if (!jar.ok) return jar;
		const remote = `${PHONE_TMP}/phoned-${jar.value.sha256.slice(0, 16)}.jar`;
		const placed = await this.#place(transport, adb, onPhone, jar.value, remote, "phoned");
		if (!placed.ok) return placed;
		const gone = await this.#lastGone(endpoint, transport, onPhone);
		if (!gone.ok) return gone;
		// sh writes its pid and start time, which app_process keeps as it takes sh's place by exec, to a file of this start's
		// own (the 22nd field of /proc/<pid>/stat is ${20} once its "<pid> (<name>) " is cut), read back after hello.
		const base = remote.slice(0, -".jar".length);
		const pidFile = `${base}-${randomBytes(4).toString("hex")}.pid`;
		const stream = await this.#adb.open(`exec:s=$(cat /proc/$$/stat); s=\${s##*") "}; set -- $s; echo $$ \${20} >${pidFile}; CLASSPATH=${remote} exec app_process / ai.agentrun.phoned.android.Main 2>${base}.log`, { timeoutMs: ADB_TIMEOUT_MS, transport });
		if (!stream.ok) return stream;
		const socket = stream.value;
		let closing = false;
		let broke: "connection" | "program" | undefined;
		let hush = () => {};
		socket.once("close", () => {
			hush();
			ended();
			// Read at once, before a next connect may replace the transport: a phone still listed as a device ended phoned.
			if (closing || broke !== undefined) return;
			void this.#adb.server("host:devices-l", { timeoutMs: ADB_TIMEOUT_MS }).then((listed) => {
				if (!listed.ok) return;
				const rows = listed.value.split("\n").map((line) => line.trim().split(/\s+/));
				broke = rows.some((row) => row[1] === "device" && row.includes(`transport_id:${transport}`)) ? "program" : "connection";
			}, () => undefined);
		});
		const client = new DaemonClient({ readable: socket, writable: socket });
		socket.resume();
		const end = async () => {
			closing = true;
			if (socket.destroyed) return;
			const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
			client.close();
			await closed;
		};
		const hello = await client.call("hello", { client: `@parcha/agentrun-computer ${VERSION}` }, { signal: this.#timeout(HELLO_TIMEOUT_MS) });
		// Read whether or not it said hello: one that did not may still run, and the next phoned here waits for it as well.
		const read = await onPhone(`shell:head -c 64 ${pidFile} && rm -f ${pidFile}`, transport);
		const said = read.ok ? read.value.trim() : "";
		const fields = /^([1-9][0-9]*) ([0-9]+)$/.exec(said);
		if (fields) this.#lastPhoned.set(endpoint, { pid: Number(fields[1]), start: fields[2] });
		if (!hello.ok) {
			await end();
			if (hello.error.unasked) return hello;
			return withBrought(vendorFail("phone-harness", `phoned did not say hello on the phone (${hello.error.code}: ${redactWords(hello.error.message)}); its log on the phone is ${base}.log`), hello.error);
		}
		if (!fields) {
			await end();
			const why = read.ok ? `it read ${show(redactWords(said.split("\n")[0] ?? ""))}` : redactWords(read.error.message);
			return vendorFail("phone-harness", `phoned said hello, and its process id could not be read back from the phone (${why}): without it the next phoned could start before this one lets go of the phone's accessibility`);
		}
		hush = watched(client, this.#silence, () => {
			broke = "connection";
			this.#silent.add(endpoint);
			ended();
			client.close();
		});
		return ok({ client, hello: hello.value, end, endedBy: () => broke });
	}

	/**
	 * Waits until the endpoint's last phoned is gone from the phone, and kills it when it outstays PHONED_EXIT_S. A phone
	 * has one accessibility connection to give, and phoned holds it until it exits: a phoned started before then finds it
	 * taken ("already registered" at its first ui call), so none starts while the last one runs.
	 */
	async #lastGone(endpoint: string, transport: string, onPhone: OnPhone): Promise<Result<void>> {
		const last = this.#lastPhoned.get(endpoint);
		if (last === undefined) return ok(undefined);
		const { pid } = last;
		const waited = await onPhone(`shell:${untilGone(last)}`, transport);
		if (!waited.ok) return waited;
		const said = waited.value.trim().split("\n").at(-1) ?? "";
		if (said === "running") {
			return vendorFail("phone-harness", `the phoned of this phone's last connection (pid ${pid}) did not exit within ${PHONED_EXIT_S} s, nor ${PHONED_KILL_S} s after a kill, and it holds the phone's accessibility: no phoned starts beside it; release this phone and create another`);
		}
		if (said !== "exited" && said !== "killed") return vendorFail("phone-harness", `the wait for the last phoned on the phone (pid ${pid}) to exit answered ${show(redactWords(said))}`);
		this.#lastPhoned.delete(endpoint);
		return ok(undefined);
	}
}

/** A file the provider puts on its phones: where it is here, and its sha256. */
interface PhoneFile {
	path: string;
	sha256: string;
}

/** A shell service on the phone by its transport id, as the adb server's socket runs it: its output, whole. */
type OnPhone = (service: string, id: string) => Promise<Result<string>>;

/**
 * Looks after one phoned's connection for as long as calls wait on it: a line that dies without a word leaves them
 * waiting for ever. A stretch in which nothing came is answered with one ping, whatever the number of calls, and one
 * that brings nothing either is told as `silent`, once. The ping is no use of the phone: it goes to phoned alone, past
 * the client that says when the phone last answered. Returns what ends the watch.
 */
function watched(client: DaemonClient, { afterMs, pingMs }: Silence, silent: () => void): () => void {
	let heard = client.heard;
	let since: number | undefined;
	let asking = false;
	const looks = setInterval(() => {
		if (asking) return;
		if (client.waiting === 0 || client.heard !== heard) {
			heard = client.heard;
			since = undefined;
		}
		if (client.waiting === 0) return;
		since ??= performance.now();
		if (performance.now() - since < afterMs) return;
		asking = true;
		void client.call("ping", {}, { signal: AbortSignal.timeout(pingMs) }).then((answer) => {
			asking = false;
			// gone: the connection ended meanwhile, by a cause of its own that the ping failed with.
			if (client.heard !== heard || (!answer.ok && answer.error.code === "gone")) return;
			clearInterval(looks);
			silent();
		});
	}, Math.ceil(afterMs / 3));
	looks.unref();
	return () => clearInterval(looks);
}

/** phoned on one phone: its connection, its hello, and how to end it (closing its stdin, which ends it). */
interface Phoned {
	client: DaemonClient;
	hello: HelloResult;
	end(): Promise<void>;
	/** Which end its stream had when it ended by itself (ComputerConnection.endedBy). */
	endedBy(): "connection" | "program" | undefined;
}

/**
 * One connection's client of the phone's shared phoned: calls go to phoned, and close lets this connection's hold of
 * the phone go. A call still running when its connection closes is cancelled (phoned gets $/cancelRequest); a later
 * one fails with gone.
 */
class PhoneClient implements ComputerClient {
	readonly #closing = new AbortController();
	#gone: Promise<unknown> = Promise.resolve();

	constructor(
		readonly daemon: DaemonClient,
		/** Lets this connection's hold of the phone go: the last one ends phoned and drops the adb transport. */
		readonly release: () => Promise<unknown>,
	) {}

	call<M extends DaemonMethod>(method: M, params: DaemonMethods[M]["params"], options: { signal?: AbortSignal } = {}): Promise<Result<DaemonMethods[M]["result"]>> {
		if (this.#closing.signal.aborted) return Promise.resolve(fail("gone", "the connection to the phone is closed"));
		const signal = options.signal ? AbortSignal.any([options.signal, this.#closing.signal]) : this.#closing.signal;
		return this.daemon.call(method, params, { signal });
	}

	brought() {
		return this.daemon.brought();
	}

	close(): void {
		if (this.#closing.signal.aborted) return;
		this.#closing.abort();
		this.#gone = this.release().catch(() => undefined);
	}

	/** Closes, and waits until the phone's hold is let go (phoned ended and the transport dropped, when it was the last). */
	async closed(): Promise<void> {
		this.close();
		await this.#gone;
	}
}

/** Whether labels carries every one of wanted. */
const carries = (labels: Record<string, string>, wanted: Record<string, string>) => Object.entries(wanted ?? {}).every(([key, value]) => labels[key] === value);

/** The error of a phone the service has in a state other than ready: gone, and what that state says of it. */
function notReady(id: string, state: Exclude<Session["state"], "ready">): Result<never> {
	const standing = state === "provisioning" ? "starting" : state === "error" ? "failed" : "stopped";
	return { ok: false, error: { code: "gone", message: `${id} is ${state}, not ready`, standing } };
}

function sessionOf(json: unknown, where: string): Result<Session> {
	const s = json as Session | undefined;
	if (typeof s !== "object" || s === null || typeof s.id !== "string" || typeof s.state !== "string") return vendorFail("phone-harness",`${where} answered ${show(json).slice(0, 200)}, not a session`);
	return ok(s);
}
