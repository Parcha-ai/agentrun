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
import { type CallerImage, callerImageKey } from "./image-spec.js";
import { configurationOf, gpuStartingImage, imageChoice, imageChoicesOf, type KindCapabilities, type ProviderEntry, selectingImage, servingRefusals, startingImage } from "./kinds.js";
import { checkGpu, type GpuSpec, type Isolation } from "./provider.js";
import type { ComputerSettingKind } from "./setting-kinds.js";
import { asksSize, SIZED_KINDS, type SizeCatalog, type SizedKind, type SizeFit, type SizeGpu, sizeCatalog, sizeFit } from "./sizes.js";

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
 * agent's setting names it: the operator's image here, namedImage, among them), or for a sandbox the caller's own by
 * name or a spec to build, where the provider takes them (kinds.ts imageChoice); absent, the kind's default. isolation: the least it may have (ISOLATION_RANK). region: where the
 * caller is, by the names the table's measuredFrom uses.
 */
export interface RouteRequest {
	readonly kind: ComputerSettingKind;
	readonly type?: string;
	readonly image?: CallerImage;
	readonly gpu?: GpuSpec;
	readonly isolation?: (typeof ISOLATION_NEEDS)[number];
	/** A sandbox's size (sizes.ts sizeFit): one of its provider's sizes by name, or CPUs and memory in GB, at least. */
	readonly size?: string;
	readonly cpus?: number;
	readonly memoryGb?: number;
	readonly persistent?: boolean;
	/** true: the computer mounts named volumes of its provider's account (ComputerSpec.volumes), so only a configuration
	 *  that declares volumes gives it. */
	readonly volumes?: boolean;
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
	/** Absent where the sweep measured no round trip: Fly's vendor-only row, and rows timed by TTI alone (Daytona's sizes). */
	readonly rttMs?: number;
	readonly usdPerHour?: number;
	readonly conformancePassedAt?: string;
}

export interface RouteOptions {
	/** Whole-machine quotes observed for this request, before ranking by price. */
	readonly livePrices?: ReadonlyMap<string, number>;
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
	{ readonly provider: string; readonly setting?: RouteSetting; readonly size?: SizeFit; readonly billing?: string } & (
		| { readonly unmeasured: false; readonly inRegion: boolean; readonly why: RouteRow; readonly demoted?: string }
		| { readonly unmeasured: true; readonly usdPerHour?: number }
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
	// Each exact type's sweep apart: the one asked, or the one a provider's size fits (its exact type, by sizeFit).
	const sweepOf = (type: string | undefined) => table.filter((row) => row.setting?.type === type);
	const offers = candidates.providers.map((entry) => ({ entry, offered: offerOf(request, entry) }));
	// A name some provider offers is that provider's image: the others that would take it as their caller's own (a
	// registry ref, a snapshot) are skipped, so "my-template" starts on the E2B that names it, not a Modal pull of it.
	// Naming is the image's alone: a namer refused for the rest of the request (GPUs, a size) still owns the name.
	const { image } = request;
	const names = (entry: ProviderEntry) => {
		const offered = offerOf({ kind: request.kind, image }, entry);
		return !("reason" in offered) && offered.caller !== true;
	};
	const namers = typeof image === "string" ? candidates.providers.filter(names).map((entry) => entry.label) : [];
	for (const { entry, offered } of offers) {
		if ("reason" in offered) {
			skipped.push({ provider: entry.id, reason: offered.reason });
			continue;
		}
		if (namers.length > 0 && offered.caller === true) {
			skipped.push({ provider: entry.id, reason: `${entry.label} names no image ${JSON.stringify(request.image)}; ${namers.join(", ")} ${namers.length === 1 ? "names" : "name"} it` });
			continue;
		}
		const { setting, size } = offered;
		const pick = { provider: entry.id, ...(entry.billing === undefined ? {} : { billing: entry.billing }), ...(setting === undefined ? {} : { setting }), ...(size === undefined ? {} : { size }) };
		const sweep = sweepOf(setting?.type ?? request.type);
		const sweptAt = latest(sweep)?.measuredAt;
		const rows = sweep.filter((row) => row.provider === entry.id && row.kind === request.kind && row.setting?.image === setting?.image);
		const conformance = rows.length > 0 ? conformanceOf(request.kind, rows, sweptAt, options) : undefined;
		const reason = candidates.ready(entry.id) ?? conformance?.stale;
		// A list price: the size it gets, where its vendor prices each size, else the provider's one price.
		const live = options.livePrices?.get(entry.id);
		const listed = live ?? size?.usdPerHour ?? entry.usdPerHour;
		if (reason !== undefined) skipped.push({ provider: entry.id, reason });
		else if (rows.length === 0) unmeasured.push({ ...pick, unmeasured: true, ...(listed === undefined ? {} : { usdPerHour: listed }) });
		else {
			const row = latest(rows.filter((one) => one.measuredFrom === request.region)) ?? latest(rows)!;
			const why = (live !== undefined || row.usdPerHour === undefined) && listed !== undefined ? { ...row, usdPerHour: listed } : row;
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

/** A size fixed by the default image does not apply to a different operator or caller image. */
function sizesForImage(entry: Pick<ProviderEntry, "sizes" | "namedImage" | "defaultImage">, kind: ComputerSettingKind, image?: string) {
	const own = entry.sizes?.[kind as SizedKind];
	const defaultImage = entry.defaultImage?.[kind];
	const other = (entry.namedImage !== undefined && entry.namedImage !== defaultImage) ||
		(image !== undefined && image !== defaultImage);
	return own?.default !== undefined && other ? { ...own, default: undefined } : own;
}

/**
 * `entry`'s size catalog for a computer of `kind` (sizes.ts sizeCatalog): its descriptor's sizes, the size of each
 * exact type among its configurations that serve the kind, and its GPU types (gpus), each with what comes with one GPU
 * where the provider fixes that and sizes nothing per call (perGpu, as sizeOf fits a GPU computer). A sandbox's and a
 * desktop's alone (SIZED_KINDS): no other kind takes a size. The default size applies when the selected image is the
 * kind's default, including when the operator explicitly names that same image.
 */
export function providerSizes(entry: Pick<ProviderEntry, "sizes" | "capabilities" | "namedImage" | "defaultImage">, kind: ComputerSettingKind, image?: string): SizeCatalog {
	if (!(SIZED_KINDS as readonly string[]).includes(kind)) return { types: [] };
	const own = sizesForImage(entry, kind, image);
	const serving = entry.capabilities.filter((one) => servingRefusals(one, kind).length === 0);
	const typed = serving.filter((one) => one.type !== undefined && one.size !== undefined).map((one) => ({ name: one.type!, ...one.size! }));
	const gpus = new Map<string, SizeGpu>();
	for (const { gpu } of serving.filter((one) => one.type === undefined && one.gpu !== undefined)) {
		const per = gpu!.perGpu !== undefined && own?.range === undefined ? { cpus: gpu!.perGpu.cpus, memoryGb: gpu!.perGpu.memoryMb / 1024, diskGb: gpu!.perGpu.diskMb / 1024 } : undefined;
		for (const type of gpu!.types) if (!gpus.has(type)) gpus.set(type, { type, max: gpu!.max, ...(per === undefined ? {} : { perGpu: per }) });
	}
	const catalog = sizeCatalog(own, typed);
	return gpus.size === 0 ? catalog : { ...catalog, gpus: [...gpus.values()] };
}

/** The size `request` gets on `entry`, by its catalog; a GPU computer's, where the provider fixes it by its GPUs
 *  (GpuCapability.perGpu) and sizes none per call, is that size alone. With no size asked, only a metered provider's declared default is known. */
function sizeOf(request: OfferRequest, entry: ProviderEntry, serving: readonly KindCapabilities[]): { fit?: SizeFit } | { reason: string } {
	const ask = { ...(request.size === undefined ? {} : { size: request.size }), ...(request.cpus === undefined ? {} : { cpus: request.cpus }), ...(request.memoryGb === undefined ? {} : { memoryGb: request.memoryGb }) };
	if (entry.gpuShapes) {
		if (!request.gpu) return { reason: `${entry.label} needs a GPU type and count` };
		const shape = entry.gpuShapes.find((s) => s.type === request.gpu?.type && s.count === request.gpu.count);
		if (!shape || ask.size || (ask.cpus ?? 0) > shape.cpus || (ask.memoryGb ?? 0) > shape.memoryGb) return { reason: `${entry.label} has no such GPU size` };
		const { cpus, memoryGb, usdPerHour } = shape;
		return { fit: { via: "default", cpus, memoryGb, usdPerHour } };
	}
	if (!asksSize(ask)) {
		if (!entry.metered || request.gpu !== undefined || request.type !== undefined) return {};
		const image = request.image === undefined ? undefined : selectingImage(entry, callerImageKey(request.image));
		const declared = sizesForImage(entry, request.kind, image)?.default;
		return declared ? { fit: { via: "default", ...declared } } : {};
	}
	if (!(SIZED_KINDS as readonly string[]).includes(request.kind)) return { reason: `only a ${SIZED_KINDS.join(" or a ")} computer takes a size, not a ${request.kind} one` };
	const gpu = request.gpu;
	const perGpu = gpu === undefined || entry.sizes?.sandbox?.range !== undefined ? undefined : serving.find((one) => one.type === undefined && one.gpu?.perGpu !== undefined)?.gpu?.perGpu;
	const catalog = gpu !== undefined && perGpu !== undefined
		? sizeCatalog({ default: { name: `${gpu.count}x${gpu.type}`, cpus: perGpu.cpus * gpu.count, memoryGb: (perGpu.memoryMb / 1024) * gpu.count, diskGb: (perGpu.diskMb / 1024) * gpu.count } }, [])
		: providerSizes(entry, request.kind, request.image === undefined ? undefined : selectingImage(entry, callerImageKey(request.image)));
	const fitted = sizeFit(ask, catalog, entry.label, entry.unsized);
	return "reason" in fitted ? fitted : { fit: fitted.fit };
}

/**
 * What `entry` gives `request`, as the router reads it for a pick: its exact setting (a type and its pinned image) where
 * the request or its size picks one, and the size it gets where known; caller where the image asked is the
 * caller's own (one this provider names none of, or a spec: kinds.ts imageChoice); or why it gives none, in words. A held
 * computer's walk reads each next provider's with this, as its start's router read the first's.
 */
export function offerOf(request: OfferRequest, entry: ProviderEntry): { setting?: RouteSetting; size?: SizeFit; caller?: true } | { reason: string } {
	const { kind } = request;
	const serving = entry.capabilities.filter((one) => servingRefusals(one, kind).length === 0);
	if (serving.length === 0) {
		const unserved = entry.unserved?.[kind];
		if (unserved !== undefined) return { reason: `${entry.label} gives no ${kind} computer: ${unserved}` };
		// The configuration nearest to serving it (fewest refusals) says why, as serve's claim would.
		const nearest = entry.capabilities.map((one) => servingRefusals(one, kind)).sort((a, b) => a.length - b.length)[0] ?? [];
		return { reason: `${entry.label}: ${nearest.join("; ")}` };
	}
	// The size first: one that fits an exact type is that type's configuration (its pinned image fixes the size).
	const sized = sizeOf(request, entry, serving);
	if ("reason" in sized) return sized;
	// An image that is an exact type's pinned one selects that type, as its name does.
	const imaged = request.type === undefined && request.image !== undefined ? serving.find((one) => one.type !== undefined && one.image === request.image)?.type : undefined;
	const pinned = request.type ?? imaged;
	let { fit } = sized;
	// A type asked (by name or by its image) has its own size alone: the size asked holds within it, or it is refused.
	if (pinned !== undefined && fit !== undefined && !(fit.via === "configuration" && fit.name === pinned)) {
		const own = serving.find((one) => one.type === pinned)?.size;
		const held = own === undefined ? undefined : sizeFit(request, sizeCatalog(undefined, [{ name: pinned, ...own }]), entry.label);
		if (held === undefined || "reason" in held) {
			const asked = request.type !== undefined ? `type ${JSON.stringify(request.type)}` : `image ${JSON.stringify(request.image)} is its ${JSON.stringify(imaged)} type, which`;
			return { reason: `${entry.label}'s ${kind} ${asked} is not the size asked${fit.name === undefined ? "" : `: that is ${JSON.stringify(fit.name)}`}` };
		}
		fit = held.fit;
	}
	const type = fit?.via === "configuration" ? fit.name : pinned;
	const matching = serving.filter((one) => one.type === type && (type === undefined || one.image !== undefined));
	if (type !== undefined && matching.length === 0) return { reason: `${entry.label} offers no ${kind} type ${JSON.stringify(type)}` };
	// An exact type starts from its own pinned image: a caller's image (one no type names, or a spec) has no such size.
	if (type !== undefined && request.image !== undefined && typeof request.image !== "string") return { reason: `${entry.label}'s ${kind} of this size is its ${JSON.stringify(type)} type, which starts from its own image, not one built from a spec` };
	const typed = type === undefined ? undefined : configurationOf(matching, request.image as string | undefined, entry.defaultImage?.[kind]);
	const chosen: { configuration: KindCapabilities; caller?: CallerImage } | { reason: string } | undefined = type === undefined ? imageChoice(entry, matching, request.image, kind) : typed && { configuration: typed };
	if (chosen !== undefined && "reason" in chosen) return chosen;
	if (chosen === undefined) {
		const images = imageChoicesOf(type === undefined ? entry : {}, type === undefined ? serving : matching, kind);
		return { reason: `${entry.label} has no ${kind} image ${JSON.stringify(request.image)}: ${images.length === 0 ? `it offers none to choose` : `its ${kind} images are ${images.join(", ")}`}` };
	}
	const { configuration, caller } = chosen;
	if (request.gpu !== undefined) {
		// Only a sandbox takes GPUs (serve's computerIssues).
		if (kind !== "sandbox") return { reason: `only a sandbox computer takes a gpu, not a ${kind} one` };
		const [refused] = checkGpu(request.gpu, configuration.gpu === undefined ? {} : { gpu: configuration.gpu });
		if (refused !== undefined) return { reason: `${entry.label}: ${refused.message}` };
		// The image and the GPUs together: where the provider makes GPU computers from some images alone (gpu.images, as
		// its check() reads them: Daytona's GPU snapshot or its default), the one this computer starts from is among them.
		// One that names no image starts from the provider's GPU image (gpuStartingImage), as serve's spec makes it.
		const images = configuration.gpu?.images;
		const starting = startingImage(entry, configuration, kind);
		const image = caller !== undefined ? callerImageKey(caller) : request.image === undefined ? gpuStartingImage(configuration, starting) : starting;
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
	// An agent's own computer starts from its provider's images: one kept between runs is never the caller's build.
	if (request.persistent === true && caller !== undefined) return { reason: `${entry.label}'s ${kind} kept for an agent between runs starts from its own images, not ${JSON.stringify(caller)}` };
	if (request.volumes === true && configuration.volumes === undefined) return { reason: `${entry.label}'s ${kind} mounts no named volumes: it declares none` };
	if (request.volumes === true && configuration.volumes?.refused !== undefined) return { reason: configuration.volumes.refused };
	return {
		...(configuration.type !== undefined && configuration.image !== undefined ? { setting: { type: configuration.type, image: configuration.image } } : {}),
		...(fit === undefined ? {} : { size: fit }),
		...(caller === undefined ? {} : { caller: true as const }),
	};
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
