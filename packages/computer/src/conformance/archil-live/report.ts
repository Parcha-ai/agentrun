// A live run's report: the JSON file, the short table, and the dry run's list with the most it could cost.
import type { LiveCheck, LiveOptions, Plan, Status } from "./check.js";
import type { LostAnswer, Repeat, SweepResult } from "./lab.js";

export interface CheckReport {
	id: string;
	n?: number;
	title: string;
	mark: string;
	status: Status;
	summary: string;
	/** How many it counted, and how many its mark is said for. */
	counts?: { now: number; full: number };
	seconds: number;
	made: number;
	lostAnswers: LostAnswer[];
	/** Calls made again after they failed on the way. */
	repeats: Repeat[];
	cleanUp: SweepResult;
	data: unknown;
}

export interface LiveReport {
	run: string;
	startedAt: string;
	endedAt?: string;
	region: string;
	sdk: string;
	node: string;
	options: LiveOptions;
	checks: CheckReport[];
	/** Anything of the run still on the account after the last look. */
	left: string[];
}

/** Archil's list prices (docs.archil.com, "Pricing & Billing", read 2026-12): a vCPU and a GiB of memory by the hour a
 *  sandbox runs, a GiB of disk by the month it is kept. */
export const PRICE = { cpuHour: 0.055, gibHour: 0.02, diskGibMonth: 0.2 } as const;
const HOURS_PER_MONTH = 730;

/**
 * The most a check can cost at list price, in dollars: as many as may run at once, each for the check's whole limit and
 * then, had this process died at its end, for one more session until Archil's own limit ends them; and the disk of all of
 * them for a day.
 */
export function mostCost({ peak, size, diskGb, sandboxes, limitMinutes }: Plan): number {
	const hours = (2 * limitMinutes) / 60;
	const running = peak * hours * (size.cpus * PRICE.cpuHour + size.memoryGb * PRICE.gibHour);
	return running + (sandboxes * diskGb * PRICE.diskGibMonth * 24) / HOURS_PER_MONTH;
}

const dollars = (value: number) => `$${value.toFixed(2)}`;
const nameOf = ({ n, id }: { n?: number; id: string }) => (n === undefined ? id : `${n} ${id}`);

/** Columns, each as wide as its widest cell; the last one is left ragged. */
function columns(rows: string[][]): string {
	const widths = (rows[0] ?? []).map((_, at) => Math.max(...rows.map((row) => (row[at] ?? "").length)));
	return rows.map((row) => row.map((cell, at) => (at === row.length - 1 ? cell : cell.padEnd(widths[at] as number))).join("  ").trimEnd()).join("\n");
}

export function planTable(checks: readonly LiveCheck[], options: LiveOptions): string {
	const plans = checks.map((check) => ({ check, plan: check.plan(options) }));
	const rows = plans.map(({ check, plan }) => [
		nameOf(check),
		`${plan.sandboxes} (${plan.peak} at once)`,
		`${plan.size.cpus} vCPU, ${plan.size.memoryGb} GB`,
		`${plan.minutes} min, at most ${plan.limitMinutes}`,
		dollars(mostCost(plan)),
		plan.makes,
	]);
	const total = plans.reduce((sum, { plan }) => sum + mostCost(plan), 0);
	return `${columns([["check", "sandboxes", "size", "time", "cost at most", "what it makes"], ...rows])}\n
The most all of it could cost at Archil's list price: ${dollars(total)}. That is every check at its time limit with its most
sandboxes running, then all of them left running for as long again. Each sandbox is deleted by Archil itself once a session
of it reaches the check's limit; a stopped or paused one stays until --sweep takes it, and costs its disk alone.`;
}

const MARKS: Record<Status, string> = { pass: "pass", fail: "FAIL", unproven: "unproven", error: "ERROR" };

/** A pass at a small count is not the mark's pass, and the table says so. */
export function statusWords({ status, counts }: Pick<CheckReport, "status" | "counts">): string {
	return counts !== undefined && counts.now < counts.full ? `${MARKS[status]} (${counts.now} of ${counts.full})` : MARKS[status];
}

export function resultTable(report: LiveReport): string {
	const rows = report.checks.map((check) => [nameOf(check), statusWords(check), `${Math.round(check.seconds)} s`, check.summary]);
	const left = report.left.length > 0 ? `\nSTILL ON THE ACCOUNT:\n${report.left.map((one) => `  ${one}`).join("\n")}\nRun again with --sweep ${report.run} --delete` : `\nNothing of run ${report.run} is left on the account.`;
	return `${columns([["check", "result", "time", "what decided it"], ...rows])}\n${left}`;
}
