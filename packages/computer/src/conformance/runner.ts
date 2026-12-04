// The runner: runs each case against a provider, one at a time, and deletes every computer it made.
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { MachineHost } from "../host.js";
import { sweep } from "../janitor.js";
import { PROVIDERS } from "../kinds.js";
import type { MountKind } from "../mount.js";
import { type ComputerClient, type ExecRunParams, type Group, GROUPS, type HelloResult } from "../protocol.js";
import type { ComputerConnection, ComputerProvider, ComputerRef, ComputerSpec, CreatedComputer } from "../provider.js";
import { type ComputerErrorCode, fail, ok, type Result } from "../result.js";
import { casesFor } from "./cases/index.js";
import { type CdpSocket, dialCdp } from "./cdp.js";
import { type StartedFixture, startFixture } from "./fixture.js";
import { kindCases, kindRunProblem, kindVerdict } from "./kind.js";
import {
	type Capability,
	type Case,
	type CaseContext,
	type CaseResult,
	type ComputerRole,
	type ConformanceOptions,
	type ConformanceReport,
	caseOs,
	coreGroups,
	type Ran,
	type RunFolder,
} from "./types.js";

/** The label every computer of a run carries, with the run's id. */
export const RUN_LABEL = "agentrun.conformance";
/**
 * The label every computer of a run also carries, with an id minted by each runConformance call, never given. Several
 * runners may share one run's id (two processes given one before file's --run), so the runner's own end-of-run sweeps
 * go by this label too: the first runner to end deletes its own computers, never another runner's live ones. The live
 * sweep's --after goes by RUN_LABEL alone, so it still takes every runner's leftovers.
 */
export const RUNNER_LABEL = "agentrun.conformance.runner";
/** A run's id: 12 hex characters, minted by the run itself or by the live sweep's --before (sweep.ts) for the run it wraps. */
export const RUN_ID = /^[0-9a-f]{12}$/;
export const newRunId = (): string => randomBytes(6).toString("hex");
/** The lifetime a run's computers ask for, at most the provider's own cap: a metered phone's cap is its hard stop. */
const LIFETIME_MS = 30 * 60_000;
const GROUP_NAMES: ReadonlySet<string> = new Set(GROUPS);
const CLOSE_MS = 10_000;

class Skip extends Error {}
/** A case that needs more computers alive at once than the run's cap: a skip, apart from Core's verdict (CaseResult.capped). */
class Capped extends Skip {
	constructor(readonly cap: number) {
		super(`${cap === 1 ? "single-device provider: " : ""}this case needs more than ${cap} ${cap === 1 ? "computer" : "computers"} alive at once, and the run holds ${cap}`);
	}
}

const show = (value: unknown) => {
	const text = value === undefined ? "undefined" : JSON.stringify(value);
	return text.length > 300 ? `${text.slice(0, 300)}...` : text;
};
const words = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/\s*\n\s*/g, " ");
const unwrap = <T>(result: Result<T>, what: string): T => {
	if (result.ok) return result.value;
	throw new Error(`${what}: ${result.error.code}: ${result.error.message}`);
};
/** Settles with promise, or after ms with undefined: a close that hangs does not hang the run. */
async function bounded<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
	const stop = new AbortController();
	try {
		return await Promise.race([promise, sleep(ms, undefined, { signal: stop.signal }).catch(() => undefined)]);
	} finally {
		stop.abort();
	}
}

/** Settles with promise, or rejects in words when it has not answered within ms, or at once when signal aborts. */
async function within<T>(promise: Promise<T>, ms: number, what: string, signal?: AbortSignal): Promise<T> {
	const stop = new AbortController();
	// The abort's listener goes when this settles, so a later abort rejects nothing left unhandled.
	let off = () => {};
	const aborted = new Promise<never>((_, reject) => {
		if (signal === undefined) return;
		const fail = () => reject(signal.reason instanceof Error ? signal.reason : new Error(`${what}: the run was aborted`));
		if (signal.aborted) return fail();
		signal.addEventListener("abort", fail, { once: true });
		off = () => signal.removeEventListener("abort", fail);
	});
	try {
		return await Promise.race([
			promise,
			sleep(ms, undefined, { signal: stop.signal }).then(() => {
				throw new Error(`${what} did not answer within ${ms / 1000} s`);
			}),
			aborted,
		]);
	} finally {
		stop.abort();
		off();
	}
}

/** Rejects when the signal aborts, with the abort's reason. */
function whenAborted(signal: AbortSignal): Promise<never> {
	return new Promise((_, reject) => {
		const fail = () => reject(signal.reason instanceof Error ? signal.reason : new Error("the run was aborted"));
		if (signal.aborted) fail();
		else signal.addEventListener("abort", fail, { once: true });
	});
}

/**
 * Runs the cases against the provider and reports each one. Every computer carries the run's label and the runner's;
 * each one a case makes is deleted when the case ends, the shared one when the run ends, then a janitor provider is
 * swept by both labels and they are listed to show nothing is left. Every provider call is bounded: one that never answers fails its case
 * or is named in the cleanup, and a computer that arrives after its case ended is deleted when it arrives.
 */
export async function runConformance(provider: ComputerProvider, options: ConformanceOptions): Promise<ConformanceReport> {
	// Given no cases, the run takes its computer's suite: a browser's own cases, as the CLI does, else the suite's.
	const { image, only, kind, signal, cases = casesFor(provider.capabilities().kind), drifted, planted, dial, mountFor, onResult, notes, caseTimeoutMs = 180_000, patience = 30_000, cleanupTimeoutMs = 60_000, fixture, gpu, long = false, concurrency } = options;
	if (kind !== undefined && only !== undefined) throw new TypeError("a run takes kind and only apart: a kind runs its own cases");
	if (concurrency !== undefined && !(Number.isSafeInteger(concurrency) && concurrency >= 1)) throw new TypeError(`concurrency is a whole number of computers, 1 or more; got ${concurrency}`);
	const cap = concurrency ?? Infinity;
	// What the provider declares of itself: as given, else the kind registry's entry for its id (health.declared), its
	// parked configurations with its offered ones: a parked one built for the suite is held to its own declaration.
	const entry = PROVIDERS.find((one) => one.id === provider.id);
	const declared = options.declared ?? (entry ? [...entry.capabilities, ...(entry.parked ?? [])] : undefined);
	const kindProblem = kind === undefined ? undefined : kindRunProblem(kind);
	if (kindProblem !== undefined) throw new TypeError(kindProblem);
	const fetcher = options.fetch ?? ((url: string, init?: { signal?: AbortSignal; method?: string }) => fetch(url, init));
	const dialer = options.cdp ?? dialCdp;
	if (options.run !== undefined && !RUN_ID.test(options.run)) throw new TypeError(`options.run is a run id the live sweep's --before mints, 12 hex characters; got ${JSON.stringify(options.run)}`);
	const run = options.run ?? newRunId();
	// This runner's own id: its create requests are named by it, not by the run's, since a provider makes one computer
	// per request name, and another runner given the same run must never find this one's.
	const runner = newRunId();
	// The cases list and attach by both, and the cleanup sweeps by both: this runner's computers alone.
	const runLabels = { [RUN_LABEL]: run, [RUNNER_LABEL]: runner };
	const capabilities = provider.capabilities();
	// A provider of the shape before groups declares none, so its kind-consistent case fails in words, not the run.
	const groups: Group[] = Array.isArray(capabilities.groups) ? capabilities.groups : [];
	/** What this kind of computer must declare: a case missing one fails, where a case missing an optional one skips. */
	const required: ReadonlySet<Capability> = new Set(coreGroups(capabilities.kind, capabilities.daemon));
	const selected = kind !== undefined ? kindCases(kind, cases) : only === undefined ? cases : cases.filter((c) => only.includes(c.group) || only.includes(c.id));
	const report: ConformanceReport = {
		provider: provider.id,
		providerVersion: provider.version,
		kind: capabilities.kind,
		daemonMode: capabilities.daemon,
		image,
		daemons: [],
		...(only === undefined ? {} : { only }),
		...(only === undefined && kind === undefined ? {} : { coreNotRun: cases.filter((c) => c.level === "core" && !selected.includes(c)).map((c) => c.id) }),
		results: [],
		core: "fail",
		undeclared: [],
		cleanup: { deleted: [], left: [], errors: [], late: [] },
		computers: { peak: 0, ...(concurrency === undefined ? {} : { cap: concurrency }) },
		...(notes !== undefined && notes.length > 0 ? { notes: [...notes] } : {}),
	};
	const deleted = new Set<string>();
	/**
	 * Provider calls a run stopped waiting for, each with what it is; the cleanup waits for them, bounded, so what they
	 * make is deleted, and names each one still pending after that in cleanup.errors.
	 */
	const pending = new Map<Promise<unknown>, string>();
	const keep = (promise: Promise<unknown>, what: string) => {
		pending.set(promise, what);
		// Both branches handled: a rejection is the caller's to report, never an unhandled one here.
		const done = () => pending.delete(promise);
		void promise.then(done, done);
	};

	// Network none, never wider, wherever the kind requires it: a provider without it fails Core rather than being tested
	// on an open network. A phone, whose kind does not require none, is tested on none when it declares it, else open.
	const network = required.has("network:none") || capabilities.network.includes("none") ? "none" : "open";
	const spec = (extra: Partial<ComputerSpec> = {}): ComputerSpec => ({
		image,
		lifetimeMs: Number.isSafeInteger(capabilities.maxLifetimeMs) && capabilities.maxLifetimeMs > 0 ? Math.min(LIFETIME_MS, capabilities.maxLifetimeMs) : LIFETIME_MS,
		network,
		...extra,
		labels: { ...extra.labels, ...runLabels },
	});
	/**
	 * The computers alive now, by the request that makes each (its retries share it), with its role: held from the
	 * request's first create until its computer is deleted, or until its creates settle with none made. One whose delete
	 * failed is `lost`: it may still be there, so it is never freed. A create past the cap waits for one to go.
	 */
	const alive = new Map<string, { role: ComputerRole; lost?: true }>();
	/** Each computer the run made, by name: the request that made it. */
	const madeBy = new Map<string, string>();
	/** The providers built with planted secrets: their creates are not capped (attempt). */
	const plantedBy = new WeakSet<ComputerProvider>();
	/** The creates of each request still unanswered. */
	const flying = new Map<string, number>();
	const waiting: Array<() => void> = [];
	const free = (request: string) => {
		if (alive.delete(request)) for (const wake of waiting.splice(0)) wake();
	};
	/** Deletes the computer, its errors in the report; true once it is deleted. */
	const release = async (ref: ComputerRef, by: ComputerProvider = provider): Promise<boolean> => {
		let gone = false;
		try {
			const released = await within(by.release(ref, "delete"), cleanupTimeoutMs, `release ${ref.name}`);
			if (released.ok) deleted.add(ref.name);
			else report.cleanup.errors.push(`release ${ref.name}: ${released.error.code}: ${released.error.message}`);
			gone = released.ok;
		} catch (error) {
			report.cleanup.errors.push(words(error).startsWith(`release ${ref.name}`) ? words(error) : `release ${ref.name} threw: ${words(error)}`);
		}
		const request = madeBy.get(ref.name);
		if (request !== undefined) {
			madeBy.delete(ref.name);
			if (gone) free(request);
			else if (alive.has(request)) alive.get(request)!.lost = true;
		}
		return gone;
	};
	/** Whether the case running now uses the run's computer: while it does, the run's computer is not deleted for room. */
	let usingShared = false;
	/**
	 * Room for `request`'s computer, of `role`, under the cap; a retry of a request that holds room already has it. While
	 * there is none, the run's computer makes way when the case running doesn't use it (and nothing more is made when it
	 * can't be deleted); a case whose own computers and the run's computer it uses fill the cap is skipped (Capped), and
	 * one whose room is held by computers that could not be deleted fails in words; else the create waits for a computer
	 * to be deleted, or for `signal`.
	 */
	const hold = async (request: string, role: ComputerRole, signal?: AbortSignal): Promise<void> => {
		while (!alive.has(request) && alive.size >= cap) {
			if (sharedRef !== undefined && !usingShared) {
				const ref = sharedRef;
				[shared, sharedRef] = [undefined, undefined];
				if (!(await release(ref))) throw new Error(`the run's computer ${ref.name} could not be deleted to make room, so --concurrency ${cap} lets no other be made`);
				continue;
			}
			const held = [...alive.values()];
			if (held.every((one) => one.lost || one.role === role || (one.role === "shared" && usingShared))) {
				const lost = held.filter((one) => one.lost).length;
				if (lost > 0) throw new Error(`--concurrency ${cap} is full: ${lost} of the run's computers could not be deleted, so no other is made`);
				throw new Capped(cap);
			}
			signal?.throwIfAborted();
			await new Promise<void>((resolve) => {
				const wake = () => {
					signal?.removeEventListener("abort", wake);
					resolve();
				};
				waiting.push(wake);
				signal?.addEventListener("abort", wake, { once: true });
			});
			signal?.throwIfAborted();
		}
		if (alive.has(request)) return;
		alive.set(request, { role });
		report.computers.peak = Math.max(report.computers.peak, alive.size);
	};
	/**
	 * A create of `request`, under the cap (hold): the room it holds is the computer's it made until that computer's
	 * delete, or is freed once every create of the request has answered with none made.
	 */
	const capped = async (request: string, role: ComputerRole, signal: AbortSignal | undefined, create: () => Promise<Result<CreatedComputer>>): Promise<Result<CreatedComputer>> => {
		flying.set(request, (flying.get(request) ?? 0) + 1);
		try {
			await hold(request, role, signal);
			const created = await create();
			if (created.ok && !madeBy.has(created.value.name)) madeBy.set(created.value.name, request);
			return created;
		} finally {
			const left = flying.get(request)! - 1;
			if (left > 0) flying.set(request, left);
			else {
				flying.delete(request);
				if (![...madeBy.values()].includes(request)) free(request);
			}
		}
	};
	/** Each computer the run made, by name: its role, "shared" or the id of the case that made it. */
	const roles = new Map<string, ComputerRole>();
	/**
	 * Records the computer's role, and the notes a create returned beside its ref, each naming the computer and its role:
	 * never dropped with the ref.
	 */
	const noteCreated = (created: Result<CreatedComputer>, role: ComputerRole) => {
		if (!created.ok) return;
		roles.set(created.value.name, role);
		if (!Array.isArray(created.value.notes)) return;
		for (const note of created.value.notes) (report.computerNotes ??= []).push({ computer: created.value.name, role, note: String(note) });
	};
	/** Deletes the computer a create gives after nobody waits for it any more, and names it in the report. */
	const lateCreate = (creating: Promise<Result<CreatedComputer>>, what: string, by: ComputerProvider = provider) =>
		keep(
			creating.then(
				async (created) => {
					noteCreated(created, "shared");
					if (!created.ok) return;
					report.cleanup.late.push(created.value.name);
					await release(created.value, by);
				},
				() => {},
			),
			what,
		);
	const createError = (result: Result<unknown>) =>
		result.ok ? "" : `create ${result.error.code === "refused" ? "was refused" : `failed (${result.error.code})`}: ${result.error.message}`;
	/** Each computer whose network none tripwire failed, or threw, by id: its words. Such a computer is never used. */
	const tripwireFailed = new Map<string, string>();
	/**
	 * Network none's tripwire on a computer a create gave (CreatedComputer.tripwire), awaited: undefined once it settled ok
	 * (or there is none), else its words, kept in tripwireFailed. The create's own outcome is not changed by it: a case
	 * that asks whether create made a computer sees that it did. The computer stays tracked by its caller, so it is
	 * deleted after the tripwire settled, never under it.
	 */
	const tripwireOf = async (created: CreatedComputer): Promise<string | undefined> => {
		if (created.tripwire === undefined) return undefined;
		const read = await created.tripwire.catch((error: unknown): Result<void> => fail("refused", `it threw: ${words(error)}`));
		if (read.ok) return undefined;
		const failed = `network none's tripwire on ${created.name}: ${read.error.message}`;
		tripwireFailed.set(created.id, failed);
		return failed;
	};
	/** Why a computer may not be used, in words (its tripwire failed), or undefined. */
	const unusable = (ref: ComputerRef) => {
		const failed = tripwireFailed.get(ref.id);
		return failed === undefined ? undefined : createError(fail("refused", failed));
	};
	/** Records a computer's first hello, naming the computer and its role: the one it was made for, else the connecting case's. */
	const sawHello = (computer: string, hello: HelloResult, role: ComputerRole) => {
		if (report.daemons.some((daemon) => daemon.computer === computer)) return;
		report.daemons.push({ computer, role: roles.get(computer) ?? role, version: hello.version, os: hello.os, arch: hello.arch, ...(hello.fence === undefined ? {} : { fence: hello.fence }), ...(hello.windowManager === undefined ? {} : { windowManager: hello.windowManager }) });
	};

	/**
	 * The run's shared computer, made the first time a case needs it or the daemon's hello, and again after it made way
	 * for a case's own under the cap (hold); `hello` is its first one's.
	 */
	let shared: Promise<{ ref: ComputerRef; hello: HelloResult } | { error: string }> | undefined;
	let sharedRef: ComputerRef | undefined;
	let hello: HelloResult | undefined;
	let made = 0;
	const getShared = () =>
		(shared ??= (async () => {
			// The run's signal ends the wait at once (Ctrl-C during setup) and reaches the create; a computer that arrives
			// after it is deleted as it lands (lateCreate).
			const stop = new AbortController();
			const both = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
			const requestId = `${runner}/shared${++made > 1 ? `/${made}` : ""}`;
			const creating = capped(requestId, "shared", both, () => provider.create(spec(), { signal: both, requestId }));
			let created: Result<CreatedComputer>;
			try {
				created = await within(creating, caseTimeoutMs, "create", signal);
			} catch (error) {
				stop.abort();
				lateCreate(creating, "create (the run's computer)");
				return { error: words(error) };
			}
			noteCreated(created, "shared");
			if (!created.ok) return { error: createError(created) };
			sharedRef = created.value;
			let failed: string | undefined;
			try {
				failed = await within(tripwireOf(created.value), caseTimeoutMs, "network none's tripwire", signal);
			} catch (error) {
				return { error: words(error) };
			}
			if (failed !== undefined) return { error: createError(fail("refused", failed)) };
			const connecting = provider.connect(created.value);
			let connected: Result<ComputerConnection>;
			try {
				connected = await within(connecting, caseTimeoutMs, "connect", signal);
			} catch (error) {
				keep(
					connecting.then((late) => (late.ok ? bounded(late.value.close(), CLOSE_MS) : undefined), () => {}),
					`connect to ${created.value.name} (the run's computer)`,
				);
				return { error: words(error) };
			}
			if (!connected.ok) return { error: `connect: ${connected.error.code}: ${connected.error.message}` };
			await bounded(connected.value.close(), CLOSE_MS);
			sawHello(created.value.name, connected.value.hello, "shared");
			hello ??= connected.value.hello;
			return { ref: created.value, hello: connected.value.hello };
		})().catch((error: unknown) => ({ error: `the provider threw: ${words(error)}` })));

	/** Why a case cannot run here, or undefined when everything it needs is declared. */
	const missing = async (needs: Capability[]): Promise<string | undefined> => {
		for (const need of needs) {
			// stream is a group (a live view, the provider's) and a provider method: a case that needs it needs stream().
			if (need === "extend" || need === "stream") {
				if (typeof provider[need] !== "function") return `the provider has no ${need}()`;
			} else if (GROUP_NAMES.has(need)) {
				if (!groups.includes(need as Group)) return `the provider does not declare ${need}`;
				// The run's first computer's hello: one that made way under the cap is not made again to be read.
				const got = hello === undefined ? await getShared() : { hello };
				if ("hello" in got && !(Array.isArray(got.hello.groups) && got.hello.groups.includes(need as Group))) {
					return `the ${capabilities.daemon === "none" ? "computer's" : "daemon's"} hello does not declare ${need}`;
				}
			} else if (need.startsWith("mount:")) {
				if (!capabilities.mount?.includes(need.slice("mount:".length) as MountKind)) return `the provider does not declare ${need}`;
			} else if (need.startsWith("network:")) {
				if (!capabilities.network.includes(need.slice("network:".length) as "none")) return `the provider does not declare ${need}`;
			} else if (need === "lifetime:janitor" && capabilities.lifetime !== "janitor") {
				return `the provider declares lifetime "${capabilities.lifetime}", not ${need}`;
			} else if (need.startsWith("user:") && !capabilities.user?.includes(need.slice("user:".length) as "root")) {
				return `the provider does not declare ${need}`;
			} else if (need === "release:stop" && !(Array.isArray(capabilities.release) && capabilities.release.includes("stop"))) {
				return `the provider does not declare ${need}`;
			} else if (need === "persistence" && capabilities.persistence === undefined) {
				return `the provider does not declare ${need}: it keeps no computer for an agent`;
			} else if (need === "vendor-agent" && !Array.isArray(capabilities.vendorAgentPorts)) {
				return `the provider does not declare ${need} (capabilities().vendorAgentPorts): no vendor's agent runs beside its computers' programs`;
			} else if (need === "secrets" && planted === undefined) {
				return "the provider takes no secret: its conformance module's ENV names no key, token or secret";
			} else if (need === "gpu" && capabilities.gpu === undefined) {
				return "the provider does not declare gpu (capabilities().gpu): it offers no GPU";
			}
		}
		return undefined;
	};

	const runCase = async (c: Case): Promise<CaseResult> => {
		/** What the case saw and records without asserting it, in the order it said it. */
		const observed: string[] = [];
		const result = (status: CaseResult["status"], reason?: string): CaseResult => ({
			id: c.id,
			level: c.level,
			group: c.group,
			status,
			...(reason === undefined ? {} : { reason }),
			...(observed.length > 0 ? { observed: [...observed] } : {}),
		});
		if (signal?.aborted) return result("fail", "not run: the run was aborted");
		usingShared = (c.computer ?? "shared") === "shared";
		const why = await missing(c.needs);
		if (why !== undefined) {
			const lacking: Capability[] = [];
			for (const need of c.needs) if ((await missing([need])) !== undefined) lacking.push(need);
			// A Core case fails when its kind requires what is missing ("a desktop computer must declare screen"); a case
			// whose missing needs are all optional is skipped and named in undeclared.
			const owed = c.level === "core" ? lacking.find((need) => required.has(need)) : undefined;
			if (owed !== undefined) {
				const who = capabilities.daemon === "none" ? `a ${capabilities.kind} computer` : `a ${capabilities.kind} computer with daemon ${capabilities.daemon}`;
				return result("fail", `${who} must declare ${owed}: ${(await missing([owed])) ?? why}`);
			}
			for (const need of lacking) if (!report.undeclared.includes(need)) report.undeclared.push(need);
			return { ...result("skip", why), undeclared: lacking };
		}
		// A case written for other systems (a POSIX program, /proc) is not this computer's to pass or fail: skipped in words.
		const systems = caseOs(c);
		if (systems !== undefined && !systems.includes(capabilities.os)) return { ...result("skip", `the case is written for ${systems.join(" or ")}, and this computer runs ${capabilities.os}`), os: systems };
		// The shared computer is made, bounded on its own, before the case's time starts.
		const sharedComputer = (c.computer ?? "shared") === "shared" ? await getShared() : undefined;
		const timeoutMs = c.timeoutMs ?? caseTimeoutMs;
		const timer = new AbortController();
		const timeout = setTimeout(() => timer.abort(new Error(`${c.id} did not finish within ${timeoutMs / 1000} s`)), timeoutMs);
		const caseSignal = signal ? AbortSignal.any([signal, timer.signal]) : timer.signal;
		const refs: Array<{ ref: ComputerRef; by: ComputerProvider }> = [];
		const connections: ComputerConnection[] = [];
		const sockets: CdpSocket[] = [];
		let started: Promise<StartedFixture> | undefined;
		/** The fixture's stop, set as soon as it is launched: one that never logs ready is stopped as well. */
		let stopFixture: (() => Promise<void>) | undefined;
		let dirs = 0;
		/** The run folders the case asked for: each is closed when the case ends, after its computers are deleted. */
		const folders: RunFolder[] = [];
		// Set when the case ends: what a provider call gives after that is ended at once, not left to the case.
		let ended = false;

		const track = (ref: ComputerRef, by: ComputerProvider = provider) => {
			if (!ended) refs.push({ ref, by });
			else {
				report.cleanup.late.push(ref.name);
				keep(release(ref, by), `release ${ref.name}`);
			}
		};
		const connect = async (ref: ComputerRef) => {
			const refused = unusable(ref);
			if (refused !== undefined) throw new Error(`connect to ${ref.name}: ${refused}`);
			const connecting = provider.connect(ref).then((connected) => {
				if (!connected.ok) return connected;
				let closing: Promise<void> | undefined;
				const once: ComputerConnection = { ...connected.value, close: () => (closing ??= connected.value.close()) };
				if (ended) keep(bounded(once.close(), CLOSE_MS), `close of a connection to ${ref.name} (${c.id})`);
				else connections.push(once);
				return ok(once);
			});
			keep(connecting, `connect to ${ref.name} (${c.id})`);
			const once = unwrap(await connecting, `connect to ${ref.name}`);
			sawHello(ref.name, once.hello, c.id);
			return once;
		};
		/** Each create of the case is its own request: the run, the case and the create's count. */
		let creates = 0;
		/**
		 * create through by, kept: what it gives is deleted when the case ends, or as it comes after that. A create with
		 * planted secrets is outside the cap: it can't use the account, so it holds no room (one it makes anyway fails its case).
		 */
		const attempt = (whole: ComputerSpec, by: ComputerProvider = provider, requestId = `${runner}/${c.id}/${++creates}`) => {
			const make = () => by.create(whole, { signal: caseSignal, requestId });
			const creating = (plantedBy.has(by) ? make() : capped(requestId, c.id, caseSignal, make)).then(async (created): Promise<Result<CreatedComputer>> => {
				noteCreated(created, c.id);
				// A retry of one request answers the computer the first attempt made: it is tracked once.
				if (created.ok && !refs.some((one) => one.ref.id === created.value.id)) track(created.value, by);
				// Tracked first, so the case's end deletes it, after its tripwire settled. The answer is create's own, the
				// tripwire awaited beside it: a case that judges create sees what it made; one that uses it is refused (unusable).
				if (created.ok) await tripwireOf(created.value);
				return created;
			});
			keep(creating, `create (${c.id})`);
			return creating;
		};
		const create = async (extra?: Partial<ComputerSpec>) => {
			const created = await attempt(spec(extra));
			if (!created.ok) throw new Error(createError(created));
			const refused = unusable(created.value);
			if (refused !== undefined) throw new Error(refused);
			return created.value;
		};

		const prepareAndRun = async () => {
			let computer: { ref: ComputerRef; connection: ComputerConnection } | undefined;
			if (sharedComputer !== undefined) {
				const got = sharedComputer;
				if ("error" in got) throw new Error(`no computer: ${got.error}`);
				computer = { ref: got.ref, connection: await connect(got.ref) };
			} else if (c.computer === "fresh") {
				const ref = await create().catch((error: unknown) => {
					throw new Error(`no computer: ${words(error)}`);
				});
				computer = { ref, connection: await connect(ref) };
			}
			const needComputer = () => {
				if (computer === undefined) throw new Error(`${c.id} asked for a computer, but it runs with none`);
				return computer;
			};
			const t: CaseContext = {
				provider,
				image,
				signal: caseSignal,
				runLabels,
				patience,
				get ref() {
					return needComputer().ref;
				},
				get client() {
					return needComputer().connection.client;
				},
				get hello() {
					return needComputer().connection.hello;
				},
				spec,
				create,
				attempt,
				track,
				connect: (ref) => connect(ref ?? needComputer().ref),
				async home() {
					if (capabilities.os === "windows") {
						// Windows has no HOME: the profile folder is USERPROFILE, read through PowerShell's own environment.
						const profile = (await t.exec(["powershell.exe", "-NoProfile", "-Command", "[Console]::Out.Write($env:USERPROFILE)"])).out.trim();
						if (!/^[A-Za-z]:[\\/]/.test(profile)) throw new Error(`USERPROFILE in the computer is ${show(profile)}, not an absolute path`);
						return profile.replace(/[\\/]+$/, "");
					}
					const env = await t.exec(["env"]);
					const home = /^HOME=(.*)$/m.exec(env.out)?.[1];
					if (home === undefined || !home.startsWith("/")) throw new Error(`HOME in the computer is ${show(home)}, not an absolute path`);
					return home.replace(/\/+$/, "") || "/";
				},
				async dir() {
					// The runner's id, not the run's: a computer whose home is a host's own may serve two runners of one run.
					const path = `${await t.home()}/agentrun-conformance-${runner}/${c.id.replace(/[^a-z0-9-]/gi, "-")}-${++dirs}`;
					await t.call("files.mkdir", { path, parents: true });
					return path;
				},
				fixture() {
					// A Windows desktop's fixture is a PowerShell script this package carries (windows-fixture.ts): no file to name.
					if (fixture === undefined && !(capabilities.kind === "desktop" && capabilities.os === "windows")) {
						return t.skip("no fixture was given: --fixture names computerd-fixture for a desktop, or the fixture APK for an Android phone");
					}
					started ??= startFixture(t, fixture ?? "", (stop) => {
						stopFixture = stop;
					});
					return started;
				},
				fetch: (url, init) => fetcher(url, { ...init, signal: init?.signal ?? caseSignal }),
				async cdp(url) {
					const socket = await dialer(url, { signal: caseSignal });
					if (ended) socket.close();
					else sockets.push(socket);
					return socket;
				},
				// The wall clock's wait ends with the case (its timeout, or the run's abort), so no timer outlives the run.
				clock: options.clock ?? { now: () => Date.now(), sleep: (ms) => sleep(ms, undefined, { signal: caseSignal }).catch(() => undefined) },
				async drifted() {
					if (drifted === undefined) return t.skip("no drifted provider was given: a provider module exports createDriftedProvider() for the drift cases");
					return await drifted();
				},
				declared,
				async planted() {
					if (planted === undefined) return t.skip("no provider with planted secrets was given: the provider takes no secret, or its module lists none in ENV");
					const got = await planted();
					plantedBy.add(got.provider);
					return got;
				},
				async dial() {
					t.assert(dial !== undefined, "the provider's machines dial the server, and the run was given no server for them: a conformance module exports dialKit() (ConformanceOptions.dial)");
					return await (dial as NonNullable<typeof dial>)();
				},
				async runFolder(kind) {
					const none = `the run was given no run folder for mount kind ${kind}`;
					if (mountFor === undefined) return t.skip(`${none}: a provider's conformance module exports mountFor(kind)`);
					const folder = await mountFor(kind);
					if (folder === undefined) return t.skip(`${none}: mountFor(${JSON.stringify(kind)}) made none`);
					if (ended) keep(bounded(folder.close().catch(() => {}), CLOSE_MS), `close of a run folder (${c.id})`);
					else folders.push(folder);
					return folder;
				},
				gpu() {
					// A GPU bills by the second: the run names the one it pays for, never a default.
					if (gpu === undefined) return t.skip("the run named no GPU: give --gpu <type>[:<count>] (or options.gpu), one the provider declares in capabilities().gpu");
					return { type: gpu.type, count: gpu.count };
				},
				long(what) {
					if (!long) t.skip(`a long case (${what}): run with --long (or options.long), as the live sweep does`);
				},
				async exec(argv: string[], extra: Partial<ExecRunParams> = {}, client: ComputerClient = t.client): Promise<Ran> {
					const ran = unwrap(await client.call("exec.run", { argv, timeoutMs: patience, ...extra }, { signal: caseSignal }), `exec.run ${show(argv)}`);
					const decode = (base64: string) => Buffer.from(base64, "base64").toString("utf8");
					return {
						exitCode: ran.exitCode,
						...(ran.signal === undefined ? {} : { signal: ran.signal }),
						out: decode(ran.stdout),
						err: decode(ran.stderr),
						timedOut: ran.timedOut,
						truncated: ran.truncated,
					};
				},
				async call(method, params, client = t.client) {
					return unwrap(await client.call(method, params, { signal: caseSignal }), method);
				},
				ok: unwrap,
				refused(result: Result<unknown>, what: string, codes?: ComputerErrorCode[]) {
					if (result.ok) throw new Error(`${what}: expected an error${codes ? ` (${codes.join(" or ")})` : ""}, got ok ${show(result.value)}`);
					if (codes && !codes.includes(result.error.code)) {
						throw new Error(`${what}: expected ${codes.join(" or ")}, got ${result.error.code}: ${result.error.message}`);
					}
					return result.error;
				},
				equal(actual, expected, what) {
					if (!Object.is(actual, expected)) throw new Error(`${what}: expected ${show(expected)}, got ${show(actual)}`);
				},
				deepEqual(actual, expected, what) {
					if (!isDeepStrictEqual(actual, expected)) throw new Error(`${what}: expected ${show(expected)}, got ${show(actual)}`);
				},
				match(text, pattern, what) {
					if (typeof text !== "string" || !pattern.test(text)) throw new Error(`${what}: expected to match ${pattern}, got ${show(text)}`);
				},
				assert(condition: unknown, what: string) {
					if (!condition) throw new Error(what);
				},
				present<T>(value: T | undefined | null, what: string): T {
					if (value === undefined || value === null) throw new Error(what);
					return value;
				},
				async until(fn, what, ms = patience) {
					const end = Date.now() + ms;
					for (;;) {
						const value = await fn();
						if (value !== undefined && value !== false) return value;
						if (Date.now() > end) throw new Error(`${what}: still not so after ${ms / 1000} s`);
						if (caseSignal.aborted) throw caseSignal.reason;
						await sleep(200);
					}
				},
				skip(reason: string): never {
					throw new Skip(reason);
				},
				observe(words: string) {
					observed.push(words);
				},
				onScreenshot(png: Uint8Array) {
					options.onScreenshot?.(png);
				},
			};
			await c.run(t);
		};

		try {
			await Promise.race([prepareAndRun(), whenAborted(caseSignal)]);
			return result("pass");
		} catch (error) {
			if (error instanceof Skip) return { ...result("skip", error.message), ...(error instanceof Capped ? { capped: error.cap } : {}) };
			if (signal?.aborted && !timer.signal.aborted) return result("fail", "the run was aborted");
			return result("fail", words(error));
		} finally {
			ended = true;
			clearTimeout(timeout);
			// The fixture is stopped while the case's connection is still open, whether or not it logged ready; a start still
			// launching is given CLOSE_MS to launch or fail first. A stop that fails is not the case's verdict.
			if (started !== undefined) {
				if (stopFixture === undefined) await bounded(started.catch(() => {}), CLOSE_MS);
				if (stopFixture !== undefined) await bounded(stopFixture().catch(() => {}), CLOSE_MS);
			}
			for (const socket of sockets) socket.close();
			for (const connection of connections) await bounded(connection.close().catch(() => {}), CLOSE_MS);
			for (const { ref, by } of refs) await release(ref, by);
			// A folder that cannot be removed is left, as a fixture that cannot be stopped is: it is not the case's verdict.
			for (const folder of folders) await bounded(folder.close().catch(() => {}), CLOSE_MS);
		}
	};

	try {
		for (const c of selected) {
			const result = await runCase(c);
			report.results.push(result);
			onResult?.(result);
		}
	} finally {
		if (shared !== undefined) await shared;
		if (sharedRef !== undefined) await release(sharedRef);
		// A kept call may keep another as it settles (a late create, then its release): wait until none is left.
		await bounded(
			(async () => {
				while (pending.size > 0) await Promise.allSettled([...pending.keys()]);
			})(),
			cleanupTimeoutMs,
		);
		// The bound kept: a call still pending may yet make a computer, so the cleanup is incomplete and Core fails.
		for (const what of pending.values()) {
			report.cleanup.errors.push(`${what} did not settle within ${cleanupTimeoutMs / 1000} s of the run's end: what it makes may be left`);
		}
		await cleanup(provider, capabilities.lifetime, runLabels, report, deleted, cleanupTimeoutMs);
	}
	// A Core case skipped for an optional group the computer does not declare, or written for another system, is not part
	// of Core's verdict; nor is one that needs more computers at once than the run's cap, but then Core is partial.
	const core = report.results.filter((r) => r.level === "core" && !(r.status === "skip" && (r.undeclared !== undefined || r.os !== undefined || r.capped !== undefined)));
	const cappedCore = report.results.some((r) => r.level === "core" && r.capped !== undefined);
	const clean = report.cleanup.left.length === 0 && report.cleanup.errors.length === 0;
	const corePassed = core.every((r) => r.status === "pass") && clean;
	if ((report.coreNotRun ?? []).length === 0) report.core = core.length > 0 && corePassed ? (cappedCore ? "partial" : "pass") : "fail";
	else report.core = corePassed && report.results.every((r) => r.status !== "fail") ? "partial" : "fail";
	if (kind !== undefined) report.kindVerdict = kindVerdict(kind, capabilities, report, selected);
	return report;
}

/**
 * Sweeps a janitor provider by the runner's labels (RUN_LABEL and RUNNER_LABEL), past every deadline, and lists them to
 * show nothing of its own is left: another runner given the same run keeps its computers.
 */
async function cleanup(
	provider: ComputerProvider,
	lifetime: "vendor" | "janitor",
	labels: Record<string, string>,
	report: ConformanceReport,
	deleted: Set<string>,
	ms: number,
) {
	try {
		if (lifetime === "janitor") {
			const stop = new AbortController();
			const swept = await within(sweep(provider, { labels, now: new Date(Date.now() + 366 * 24 * 60 * 60_000), signal: stop.signal }), ms, "the sweep").catch(
				(error: unknown) => {
					stop.abort();
					return fail("timeout", words(error));
				},
			);
			if (swept.ok) for (const name of swept.value.deleted) deleted.add(name);
			else report.cleanup.errors.push(`sweep: ${swept.error.code}: ${swept.error.message}`);
		}
		const listed = await within(provider.list(labels), ms, `list ${JSON.stringify(labels)}`);
		if (listed.ok) report.cleanup.left = listed.value.map((info) => info.ref.name).sort();
		else report.cleanup.errors.push(`list ${JSON.stringify(labels)}: ${listed.error.code}: ${listed.error.message}`);
		// Nothing left behind, read from the vendor itself: a provider on the shared machine-host adapter is swept by the
		// runner's labels through its host, as the live sweep (sweep.ts) does by the run's, and every machine it finds must
		// be gone.
		const host = (provider as { host?: MachineHost }).host;
		if (host !== undefined && typeof host.list === "function") {
			const { sweepMachines } = await import("./sweep.js");
			const said: string[] = [];
			const swept = await within(sweepMachines(host, { labels, run: labels[RUN_LABEL] as string, waitMs: ms, onWords: (words) => said.push(words) }), ms * 2, "the sweep of the run's machines");
			report.cleanup.errors.push(...said.map((words) => `sweep: ${words}`));
			if (!swept.ok) report.cleanup.errors.push(`sweep: ${swept.error.code}: ${swept.error.message}`);
			else {
				report.cleanup.sweep = swept.value;
				if (swept.value.stillThere.length > 0) report.cleanup.errors.push(`sweep: nothing left behind fails: still there ${swept.value.stillThere.join(", ")}`);
			}
		}
	} catch (error) {
		report.cleanup.errors.push(words(error));
	}
	report.cleanup.deleted = [...deleted];
}
