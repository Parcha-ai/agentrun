// What a live check is, and what it answers.
import type { Lab, Size } from "./lab.js";
import type { LiveArchil } from "./vendor.js";

/** The counts and sizes of a run, each a flag. */
export interface LiveOptions {
	/** Check 2: forks of one stopped template. */
	forks: number;
	/** Check 3: pauses and wakes of one sandbox. */
	cycles: number;
	/** Check 7: denied forks whose template holds a service that starts at boot. */
	bootForks: number;
	/** Check 9: sandboxes working at once. */
	together: number;
	/** Check 6: requests after the token is gone. */
	lateRequests: number;
	/** Check 1's size, and check 9's CPUs and memory. */
	cpus: number;
	memoryGb: number;
	diskGb: number;
	/** Check 5's transfer each way. */
	transferMb: number;
	/** Check 9: how much work each part does, 1 being about 20 s. */
	work: number;
	/** The most sandboxes that run at once. */
	maxRunning: number;
	image: string;
	/** Check 8: the npm version or tag of the server it installs. */
	server: string;
}

export const SMALL: LiveOptions = { forks: 2, cycles: 3, bootForks: 3, together: 2, lateRequests: 100, cpus: 8, memoryGb: 16, diskGb: 50, transferMb: 100, work: 1, maxRunning: 4, image: "", server: "latest" };
/** The counts the pass marks are said for. */
export const FULL: Pick<LiveOptions, "forks" | "cycles" | "bootForks" | "together" | "maxRunning"> = { forks: 30, cycles: 50, bootForks: 10, together: 10, maxRunning: 10 };

export type Status = "pass" | "fail" | "unproven" | "error";

export interface Outcome {
	/** unproven: it ran, and what it saw settles nothing (a control failed, the machine was too noisy). */
	status: Exclude<Status, "error">;
	/** One line: what decided it. */
	summary: string;
	/** Everything measured, for the report. */
	data: unknown;
}

/** What a check makes, for the dry run: the most that runs at once, for how long at the very most. */
export interface Plan {
	makes: string;
	/** Every sandbox it makes, forks included. */
	sandboxes: number;
	/** The most that run at once, each of `size`. */
	peak: number;
	size: Size;
	/** Disk each one holds beyond its image, GB. */
	diskGb: number;
	/** About how long it takes. */
	minutes: number;
	/** The check is ended here, and Archil ends each sandbox's session at this age. */
	limitMinutes: number;
	/** How many it counts now and for its pass mark, when it counts. */
	counts?: { now: number; full: number };
}

export interface CheckContext {
	lab: Lab;
	options: LiveOptions;
	region: string;
	log(line: string): void;
	signal: AbortSignal;
	/** For the check of the SDK itself, against a server on this machine. */
	loadArchil(): Promise<LiveArchil>;
	/** Names resolved out here; default the system's resolver. */
	resolve?(name: string): Promise<string[]>;
}

export interface LiveCheck {
	id: string;
	/** Its number, 1 to 9; the facts have none. */
	n?: number;
	title: string;
	/** The pass mark in words. */
	mark: string;
	plan(options: LiveOptions): Plan;
	run(context: CheckContext): Promise<Outcome>;
}

/** The sizes most checks use: enough for Node and the app. */
export const SMALL_BOX: Size = { cpus: 2, memoryGb: 4 };

/** Nearest rank over the values, as ../tti.ts counts it. A missing answer is Infinity and sorts last. */
export function percentile(values: readonly number[], p: number): number {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))] ?? Number.NaN;
}
export const seconds = (ms: number): string => (Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)} s` : "never");
export const round = (value: number, digits = 1): number => Math.round(value * 10 ** digits) / 10 ** digits;
