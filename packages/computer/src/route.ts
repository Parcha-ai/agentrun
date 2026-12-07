// The router's choice of a computer: for what a run asks (a setting kind, an image, GPUs, an isolation at least, a
// computer kept between runs, fast or cheap), which providers can give it, in the order to try them, and why each other
// one can't. A provider is offered by the rules Settings offers it by (kinds.ts servingRefusals and configurationOf,
// provider.ts checkGpu), read off its descriptor's configurations alone, so the router never picks one a save would
// refuse; whether it can run here (its keys, its network) is the caller's word, ready(id).
// The order is read from a table of measurements, by provider, kind and exact setting if asked: boot time, round trip,
// price and last conformance pass. A pass counts when it is within maxAgeDays of the newest measurement in its sweep.
// Default and typed measurements have separate sweeps. A measured provider whose last
// pass is older than that is dropped (it fell out of the sweeps); one the sweep measured with no pass is offered after
// every other, demoted, saying why. A provider with no row is offered after every measured one that passed, unmeasured:
// the table says nothing of it, fast or slow, passing or not. Rows measured from the caller's region rank before the
// others, since a round trip measured from elsewhere is not the caller's. Pure: no I/O, no clock, no environment.
import { configurationOf, imageChoicesOf, type ProviderEntry, selectingImage, servingRefusals, startingImage } from "./kinds.js";
import { checkGpu, type GpuSpec, type Isolation } from "./provider.js";
import type { ComputerSettingKind } from "./setting-kinds.js";

/**
 * Isolation as a need reads it, weakest first: a container shares the host's kernel; gVisor puts a kernel of its own,
 * in user space, between the programs and the host's; a microVM and a VM each run a guest kernel behind a hypervisor,
 * one level, as the lighter monitor is no thinner a wall; a machine is hardware of its own. host is none of these, so
 * no need asks for it. A computer meets a need at its level or above.
 */
export const ISOLATION_RANK: Readonly<Record<Isolation, number>> = { host: 0, container: 1, gvisor: 2, microvm: 3, vm: 3, machine: 4 };
/** The isolations a request may need, weakest first. */
export const ISOLATION_NEEDS = ["container", "gvisor", "microvm", "vm", "machine"] as const satisfies readonly Isolation[];

/**
 * What a run asks of its computer. type: an exact provider configuration. image: one the provider offers by name (kinds.ts imageChoicesOf, as an
 * agent's setting names it: the operator's image here, namedImage, among them); absent, the kind's default. isolation: the least it may have (ISOLATION_RANK). region: where the
 * caller is, by the names the table's measuredFrom uses.
 */
export interface RouteRequest {
	readonly kind: ComputerSettingKind;
	readonly type?: string;
	readonly image?: string;
	readonly gpu?: GpuSpec;
	readonly isolation?: (typeof ISOLATION_NEEDS)[number];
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

/** An exact configuration's type and pinned image. Default offers have no exact setting. */
export interface RouteSetting {
	readonly type: string;
	readonly image: string;
}

/** One provider's kind or exact setting, measured from one place at one time, with its last conformance pass. */
export interface RouteRow {
	readonly provider: string;
	readonly kind: string;
	readonly setting?: RouteSetting;
	readonly measuredFrom: string;
	readonly measuredAt: string;
	readonly bootMs: number;
	/** Absent where the bench measured the vendor alone, with no call into the computer (Fly's vendor-only row). */
	readonly rttMs?: number;
	readonly usdPerHour?: number;
	readonly conformancePassedAt?: string;
}

export interface RouteOptions {
	/** The oldest conformance pass that still counts, in days before the selected sweep's newest measuredAt. */
	readonly maxAgeDays: number;
}

/**
 * A provider picked. Measured: the row its rank was read from, whole (the numbers, where and when they were measured),
 * and whether that place is the request's region; demoted, when the sweep measured its kind but has no conformance pass
 * of it on record: why it ranks after every unmeasured one. Unmeasured: no row of its kind, so it ranks after every
 * measured one that passed.
 */
export type RoutePick =
	{ readonly provider: string; readonly setting?: RouteSetting } & (
		| { readonly unmeasured: false; readonly inRegion: boolean; readonly why: RouteRow; readonly demoted?: string }
		| { readonly unmeasured: true }
	);

/** A provider not picked, and why, in one sentence. */
export interface RouteSkip {
	readonly provider: string;
	readonly reason: string;
}

const DAY_MS = 86_400_000;

/** The providers that can give what `request` asks, best first (the fallback order), and each one that can't, with why. */
export function routeComputer(request: RouteRequest, candidates: RouteCandidates, table: readonly RouteRow[], options: RouteOptions): { picks: RoutePick[]; skipped: RouteSkip[] } {
	const measured: Extract<RoutePick, { unmeasured: false }>[] = [];
	const demoted: Extract<RoutePick, { unmeasured: false }>[] = [];
	const unmeasured: RoutePick[] = [];
	const skipped: RouteSkip[] = [];
	const sweep = table.filter((row) => row.setting?.type === request.type);
	const sweptAt = latest(sweep)?.measuredAt;
	for (const entry of candidates.providers) {
		const offered = offerOf(request, entry);
		if ("reason" in offered) {
			skipped.push({ provider: entry.id, reason: offered.reason });
			continue;
		}
		const { setting } = offered;
		const pick = { provider: entry.id, ...(setting === undefined ? {} : { setting }) };
		const rows = sweep.filter((row) => row.provider === entry.id && row.kind === request.kind && row.setting?.image === setting?.image);
		const conformance = rows.length > 0 ? conformanceOf(request.kind, rows, sweptAt, options) : undefined;
		const reason = candidates.ready(entry.id) ?? conformance?.stale;
		if (reason !== undefined) skipped.push({ provider: entry.id, reason });
		else if (rows.length === 0) unmeasured.push({ ...pick, unmeasured: true });
		else {
			const why = latest(rows.filter((row) => row.measuredFrom === request.region)) ?? latest(rows)!;
			const inRegion = request.region !== undefined && why.measuredFrom === request.region;
			if (conformance?.unpassed === undefined) measured.push({ ...pick, unmeasured: false, inRegion, why });
			else demoted.push({ ...pick, unmeasured: false, inRegion, why, demoted: conformance.unpassed });
		}
	}
	const order = request.prefer === "fast" ? fastOrder : cheapOrder;
	const rank = (a: Extract<RoutePick, { unmeasured: false }>, b: Extract<RoutePick, { unmeasured: false }>) => Number(b.inRegion) - Number(a.inRegion) || order(a.why, b.why) || byId(a.provider, b.provider);
	measured.sort(rank);
	demoted.sort(rank);
	unmeasured.sort((a, b) => byId(a.provider, b.provider));
	return { picks: [...measured, ...unmeasured, ...demoted], skipped };
}

/**
 * Why Settings would not offer `entry` for `request`: it serves no such kind, offers no such image, gives no such GPUs
 * (or none from the image the computer starts from: gpu.images), isolates less than asked, or keeps no computer. Each is the configuration's the request's image selects, as the
 * claim reads it (configurationOf, by selectingImage): the kind's default where it names none, or names the operator's
 * image here (`entry` as a server has it: namedImage). A caller that names its provider asks this alone, the
 * provider's readiness being the run's to refuse.
 */
export function offerRefusal(request: OfferRequest, entry: ProviderEntry): string | undefined {
	const offered = offerOf(request, entry);
	return "reason" in offered ? offered.reason : undefined;
}

type OfferRequest = Omit<RouteRequest, "prefer" | "region">;

function offerOf(request: OfferRequest, entry: ProviderEntry): { setting?: RouteSetting } | { reason: string } {
	const { kind } = request;
	const serving = entry.capabilities.filter((one) => servingRefusals(one, kind).length === 0);
	if (serving.length === 0) {
		const unserved = entry.unserved?.[kind];
		if (unserved !== undefined) return { reason: `${entry.label} gives no ${kind} computer: ${unserved}` };
		// The configuration nearest to serving it (fewest refusals) says why, as serve's claim would.
		const nearest = entry.capabilities.map((one) => servingRefusals(one, kind)).sort((a, b) => a.length - b.length)[0] ?? [];
		return { reason: `${entry.label}: ${nearest.join("; ")}` };
	}
	const matching = serving.filter((one) => one.type === request.type && (request.type === undefined || one.image !== undefined));
	if (request.type !== undefined && matching.length === 0) return { reason: `${entry.label} offers no ${kind} type ${JSON.stringify(request.type)}` };
	const image = request.type === undefined ? selectingImage(entry, request.image) : request.image;
	const configuration = configurationOf(matching, image, entry.defaultImage?.[kind]);
	if (configuration === undefined) {
		const images = imageChoicesOf(request.type === undefined ? entry : {}, matching, kind);
		return { reason: `${entry.label} has no ${kind} image ${JSON.stringify(request.image)}: ${images.length === 0 ? `it offers none to choose` : `its ${kind} images are ${images.join(", ")}`}` };
	}
	if (request.gpu !== undefined) {
		// Only a sandbox takes GPUs (serve's computerIssues).
		if (kind !== "sandbox") return { reason: `only a sandbox computer takes a gpu, not a ${kind} one` };
		const [refused] = checkGpu(request.gpu, configuration.gpu === undefined ? {} : { gpu: configuration.gpu });
		if (refused !== undefined) return { reason: `${entry.label}: ${refused.message}` };
		// The image and the GPUs together: where the provider makes GPU computers from some images alone (gpu.images, as
		// its check() reads them: Daytona's GPU snapshot or its default), the one this computer starts from is among them.
		const images = configuration.gpu?.images;
		const image = startingImage(entry, configuration, kind);
		if (images !== undefined && image !== undefined && !images.includes(image)) return { reason: `${entry.label}: a GPU computer here starts from ${images.join(" or ")} alone, not ${JSON.stringify(image)}` };
	}
	if (request.isolation !== undefined) {
		// A GPU computer's isolation is its GPUs', where they say one (Modal's run on gVisor).
		const isolation = (request.gpu !== undefined ? configuration.gpu?.isolation : undefined) ?? configuration.isolation;
		if (ISOLATION_RANK[isolation] < ISOLATION_RANK[request.isolation]) return { reason: `${entry.label}: its ${kind}${request.gpu !== undefined ? " with GPUs" : ""} is isolated by ${isolation}, less than ${request.isolation}` };
	}
	// A kept computer is the selected configuration's to keep, as Settings' save reads it (persistenceIssues).
	if (request.persistent === true && configuration.persistence === undefined) {
		return { reason: `${entry.label}'s ${request.image === undefined ? "default" : JSON.stringify(request.image)} ${kind} keeps no computer for an agent between runs: it declares no persistence` };
	}
	return configuration.type !== undefined && configuration.image !== undefined ? { setting: { type: configuration.type, image: configuration.image } } : {};
}

/**
 * A measured provider's kind as its conformance passes read: unpassed, the sweep measured it with no pass on record (it
 * is offered, demoted); stale, its latest pass is more than maxAgeDays before the table's sweep, sweptAt (it is
 * skipped); neither, it passed. A table with no readable measuredAt has no sweep to judge a pass's age by: any counts.
 */
function conformanceOf(kind: string, rows: readonly RouteRow[], sweptAt: string | undefined, { maxAgeDays }: RouteOptions): { unpassed?: string; stale?: string } {
	const passes = rows.flatMap((row) => (row.conformancePassedAt !== undefined && Number.isFinite(Date.parse(row.conformancePassedAt)) ? [row.conformancePassedAt] : []));
	if (passes.length === 0) return { unpassed: `its ${kind} has no conformance pass on record` };
	const last = passes.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a));
	const swept = sweptAt === undefined ? Number.NaN : Date.parse(sweptAt);
	if (!Number.isFinite(swept)) return {};
	const days = (swept - Date.parse(last)) / DAY_MS;
	return days <= maxAgeDays ? {} : { stale: `its ${kind} last passed conformance on ${last}, ${Math.floor(days)} days before the table's newest measurement (${sweptAt}), more than ${maxAgeDays}` };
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
