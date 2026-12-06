// The router's choice of a computer: for what a run asks (a setting kind, GPUs, a computer kept between runs, fast or
// cheap), which providers can give it, in the order to try them, and why each other one can't. A provider is offered by
// the rules Settings offers it by (kinds.ts servingRefusals and configurationOf, provider.ts checkGpu), so the router
// never picks one a save would refuse; whether it can run here (its keys, its network) is the caller's word, ready(id).
// The order is read from a table of measurements, each row one provider's kind measured from one place on one day: its
// boot time, its round trip, its price, its last conformance pass. A measured provider whose kind passed no conformance
// within maxAgeDays is dropped. A provider with no row is offered last, unmeasured: the table says nothing of it, fast
// or slow, passing or not. Rows measured from the caller's region rank before the others, since a round trip measured
// from elsewhere is not the caller's. Pure: no I/O, no clock (now comes in), no environment.
import { configurationOf, type ProviderEntry, servingRefusals } from "./kinds.js";
import { checkGpu, type GpuSpec } from "./provider.js";
import type { ComputerSettingKind } from "./setting-kinds.js";

/** What a run asks of its computer. region: where the caller is, by the names the table's measuredFrom uses. */
export interface RouteRequest {
	readonly kind: ComputerSettingKind;
	readonly gpu?: GpuSpec;
	readonly persistent?: boolean;
	/** fast: least boot time, then least round trip. cheap: least price an hour (an unknown one after every known), then least boot time. */
	readonly prefer: "fast" | "cheap";
	readonly region?: string;
}

/** The providers to choose among (kinds.ts PROVIDERS, or a server's), and why one can't run here; undefined when it can. */
export interface RouteCandidates {
	readonly providers: readonly ProviderEntry[];
	ready(id: string): string | undefined;
}

/** One provider's kind, measured from one place (measuredFrom) at one time (measuredAt, ISO), with its last conformance pass. */
export interface RouteRow {
	readonly provider: string;
	readonly kind: string;
	readonly measuredFrom: string;
	readonly measuredAt: string;
	readonly bootMs: number;
	/** Absent where the bench measured the vendor alone, with no call into the computer (Fly's vendor-only row). */
	readonly rttMs?: number;
	readonly usdPerHour?: number;
	readonly conformancePassedAt?: string;
}

export interface RouteOptions {
	readonly now: Date;
	/** The oldest conformance pass, in days before now, that still counts. */
	readonly maxAgeDays: number;
}

/**
 * A provider picked. Measured: the row its rank was read from, whole (the numbers, where and when they were measured),
 * and whether that place is the request's region. Unmeasured: no row of its kind, so it ranks after every measured one.
 */
export type RoutePick =
	| { readonly provider: string; readonly unmeasured: false; readonly inRegion: boolean; readonly why: RouteRow }
	| { readonly provider: string; readonly unmeasured: true };

/** A provider not picked, and why, in one sentence. */
export interface RouteSkip {
	readonly provider: string;
	readonly reason: string;
}

const DAY_MS = 86_400_000;

/** The providers that can give what `request` asks, best first (the fallback order), and each one that can't, with why. */
export function routeComputer(request: RouteRequest, candidates: RouteCandidates, table: readonly RouteRow[], options: RouteOptions): { picks: RoutePick[]; skipped: RouteSkip[] } {
	const measured: Extract<RoutePick, { unmeasured: false }>[] = [];
	const unmeasured: RoutePick[] = [];
	const skipped: RouteSkip[] = [];
	for (const entry of candidates.providers) {
		const rows = table.filter((row) => row.provider === entry.id && row.kind === request.kind);
		const reason = offerRefusal(request, entry) ?? candidates.ready(entry.id) ?? (rows.length > 0 ? conformanceRefusal(request.kind, rows, options) : undefined);
		if (reason !== undefined) skipped.push({ provider: entry.id, reason });
		else if (rows.length === 0) unmeasured.push({ provider: entry.id, unmeasured: true });
		else {
			const why = latest(rows.filter((row) => row.measuredFrom === request.region)) ?? latest(rows)!;
			measured.push({ provider: entry.id, unmeasured: false, inRegion: request.region !== undefined && why.measuredFrom === request.region, why });
		}
	}
	const order = request.prefer === "fast" ? fastOrder : cheapOrder;
	measured.sort((a, b) => Number(b.inRegion) - Number(a.inRegion) || order(a.why, b.why) || byId(a.provider, b.provider));
	unmeasured.sort((a, b) => byId(a.provider, b.provider));
	return { picks: [...measured, ...unmeasured], skipped };
}

/** Why Settings would not offer `entry` for `request`: it serves no such kind, gives no such GPUs, or keeps no computer. */
function offerRefusal(request: RouteRequest, entry: ProviderEntry): string | undefined {
	const { kind } = request;
	const serving = entry.capabilities.filter((one) => servingRefusals(one, kind).length === 0);
	if (serving.length === 0) {
		const unserved = entry.unserved?.[kind];
		if (unserved !== undefined) return `${entry.label} gives no ${kind} computer: ${unserved}`;
		// The configuration nearest to serving it (fewest refusals) says why, as serve's claim would.
		const nearest = entry.capabilities.map((one) => servingRefusals(one, kind)).sort((a, b) => a.length - b.length)[0] ?? [];
		return `${entry.label}: ${nearest.join("; ")}`;
	}
	if (request.gpu !== undefined) {
		// Only a sandbox takes GPUs (serve's computerIssues), and the ones it gives are its sandbox configuration's (sandboxGpu).
		if (kind !== "sandbox") return `only a sandbox computer takes a gpu, not a ${kind} one`;
		const offered = serving.find((one) => one.gpu !== undefined)?.gpu;
		const [refused] = checkGpu(request.gpu, offered === undefined ? {} : { gpu: offered });
		if (refused !== undefined) return `${entry.label}: ${refused.message}`;
	}
	// A kept computer is the default configuration's to keep, as Settings' save reads it (persistenceIssues).
	if (request.persistent === true && configurationOf(serving, undefined, entry.defaultImage?.[kind])?.persistence === undefined) {
		return `${entry.label}'s default ${kind} keeps no computer for an agent between runs: it declares no persistence`;
	}
	return undefined;
}

/** Why a measured provider's kind does not count as passing: no pass on record, or its latest is older than maxAgeDays. */
function conformanceRefusal(kind: string, rows: readonly RouteRow[], { now, maxAgeDays }: RouteOptions): string | undefined {
	const passes = rows.flatMap((row) => (row.conformancePassedAt !== undefined && Number.isFinite(Date.parse(row.conformancePassedAt)) ? [row.conformancePassedAt] : []));
	if (passes.length === 0) return `its ${kind} has no conformance pass on record`;
	const last = passes.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a));
	const days = (now.getTime() - Date.parse(last)) / DAY_MS;
	return days <= maxAgeDays ? undefined : `its ${kind} last passed conformance on ${last}, ${Math.floor(days)} days ago, more than ${maxAgeDays}`;
}

/** The row measured last (an unreadable date the oldest); of two at one time, the first in the table. */
function latest(rows: readonly RouteRow[]): RouteRow | undefined {
	const at = (row: RouteRow) => {
		const time = Date.parse(row.measuredAt);
		return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY;
	};
	return rows.reduce<RouteRow | undefined>((best, row) => (best === undefined || at(row) > at(best) ? row : best), undefined);
}

/** Least first; a number that is not one (absent, NaN) after every number. */
function least(a: number | undefined, b: number | undefined): number {
	const known = (value: number | undefined): value is number => typeof value === "number" && Number.isFinite(value);
	if (known(a) && known(b)) return a - b;
	return Number(known(b)) - Number(known(a));
}

const fastOrder = (a: RouteRow, b: RouteRow): number => least(a.bootMs, b.bootMs) || least(a.rttMs, b.rttMs);
const cheapOrder = (a: RouteRow, b: RouteRow): number => least(a.usdPerHour, b.usdPerHour) || least(a.bootMs, b.bootMs);
const byId = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
