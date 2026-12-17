// A computer's size: the catalog each provider declares of the sizes its create gives a sandbox or a desktop (its
// descriptor's `sizes`, by kind, and the size of each exact type among its configurations), and the one size a request
// gets from it. A request names a size by its name, or asks for CPUs and memory, at least: a range (a vendor that sizes
// each computer as asked, Modal) gives what is asked, rounded up to what it takes; a list of named sizes gives the
// smallest that holds it. A provider with no catalog for the kind gives the size it makes and takes none asked for.
// Pure: data and arithmetic, no vendor call.

/** One named size: its CPUs, its memory and, where the vendor says it, its disk, in GB (GiB, as the vendors count them). */
export interface SizeType {
	readonly name: string;
	readonly cpus: number;
	readonly memoryGb: number;
	readonly diskGb?: number;
	/** Its list price while it runs, in USD per hour, where the vendor prices each size: the router's price for a computer of this size. */
	readonly usdPerHour?: number;
}

/** A range a vendor sizes a computer in, each bound included; whole: only whole numbers. */
export interface SizeBounds {
	readonly least: number;
	readonly most: number;
	readonly whole?: boolean;
	/** The smallest increment the adapter takes, in this bound's units (1/1024 GiB for whole MB). */
	readonly step?: number;
}

/**
 * The sizes a provider's create gives a sandbox, as its adapter takes them (spec.cpus, spec.memoryMb): a range it sizes
 * each computer in (with, where the vendor caps it, the least and most memory a CPU may have), named sizes its create picks by the
 * CPUs and memory asked (Cloudflare's instance types, Render's plans), and the size a computer gets with none asked,
 * where it is fixed and known (E2B's template, Daytona's snapshot). Declare only what the adapter honors.
 */
export interface ComputerSizes {
	readonly range?: { readonly cpus: SizeBounds; readonly memoryGb: SizeBounds; readonly minMemoryGbPerCpu?: number; readonly memoryGbPerCpu?: number };
	readonly types?: readonly SizeType[];
	readonly default?: SizeType;
}

/** The kinds a computer may be sized as: a sandbox and a desktop. A phone's and a browser's size is their provider's. */
export const SIZED_KINDS = ["sandbox", "desktop"] as const;
export type SizedKind = (typeof SIZED_KINDS)[number];
/** A provider's sizes, by kind: each kind's adapter path honors its own (Orgo sizes a desktop alone). */
export type ProviderSizes = { readonly [kind in SizedKind]?: ComputerSizes };

/** What a request asks of a computer's size: a size by name, or CPUs and memory at least. */
export interface SizeAsk {
	readonly size?: string;
	readonly cpus?: number;
	readonly memoryGb?: number;
}

/**
 * The size a computer gets, and how: "range", sized as asked (spec.cpus, spec.memoryMb); "type", a named size its create
 * picks by those same CPUs and memory; "configuration", an exact type among the provider's configurations (its pinned
 * image fixes the size: RouteRequest.type); "default", the size it gets with none asked (nothing to send).
 */
export type SizeFit = { readonly via: "range" | "type" | "configuration" | "default"; readonly name?: string; readonly cpus?: number; readonly memoryGb?: number; readonly diskGb?: number; readonly usdPerHour?: number };

/**
 * One GPU type a provider gives a sandbox, as its catalog shows it: the most one computer has, and what comes with each
 * GPU where the provider fixes it (GpuCapability.perGpu: Daytona's H100, 16 CPUs, 100 GB, 400 GB disk). Absent perGpu,
 * the computer's CPUs and memory are the provider's range's, asked beside the GPUs (Modal).
 */
export interface SizeGpu {
	readonly type: string;
	readonly max: number;
	readonly perGpu?: { readonly cpus: number; readonly memoryGb: number; readonly diskGb: number };
}

/** A provider's catalog as a caller reads it: its range, every named size (its own, its exact types', its default), and
 *  its GPU types with what comes with them, where it gives any. */
export interface SizeCatalog {
	readonly range?: ComputerSizes["range"];
	readonly types: readonly (SizeType & { readonly via: "type" | "configuration" | "default" })[];
	readonly gpus?: readonly SizeGpu[];
}

/** Whether `ask` asks for a size at all. */
export const asksSize = (ask: SizeAsk): boolean => ask.size !== undefined || ask.cpus !== undefined || ask.memoryGb !== undefined;

/** A provider's catalog: `sizes` (its descriptor's) and `typed` (its configurations' exact types that declare a size). */
export function sizeCatalog(sizes: ComputerSizes | undefined, typed: readonly SizeType[]): SizeCatalog {
	const types = [
		...(sizes?.types ?? []).map((one) => ({ ...one, via: "type" as const })),
		...typed.map((one) => ({ ...one, via: "configuration" as const })),
		// A default that is also a named plan stays a type for explicit requests, so create still receives its size.
		...(sizes?.default && !sizes.types?.some((one) => one.name === sizes.default?.name) ? [{ ...sizes.default, via: "default" as const }] : []),
	];
	return { ...(sizes?.range ? { range: sizes.range } : {}), types };
}

/** GB as a person reads them. */
const gb = (value: number): string => `${Number(value.toFixed(3))} GB`;
/** A named size in words: "standard-2 (1 CPUs, 6 GB)". */
export const sizeWords = (one: SizeType): string => `${one.name} (${one.cpus} CPUs, ${gb(one.memoryGb)}${one.diskGb === undefined ? "" : `, ${gb(one.diskGb)} disk`})`;
const catalogWords = (catalog: SizeCatalog): string =>
	[
		...(catalog.range ? [`${catalog.range.cpus.least} to ${catalog.range.cpus.most} CPUs with ${gb(catalog.range.memoryGb.least)} to ${gb(catalog.range.memoryGb.most)}`] : []),
		...catalog.types.map(sizeWords),
	].join("; ");

/** `value` raised to `bounds.least` and then to the next allowed increment; undefined past `bounds.most`. */
function within(value: number, bounds: SizeBounds): number | undefined {
	const raised = Math.max(value, bounds.least);
	const step = bounds.whole ? 1 : bounds.step;
	const taken = step === undefined ? raised : Math.ceil(raised / step) * step;
	return taken <= bounds.most ? taken : undefined;
}

/** Round memory to the unit that create will receive before sizing its CPUs. Apply the CPU floor to
 *  memory in the same units. An adapter can check an exact allocation by comparing it with this fit. */
export function rangeFit(ask: SizeAsk, range: NonNullable<ComputerSizes["range"]>): SizeFit | undefined {
	const requested = ask.memoryGb === undefined ? undefined : within(ask.memoryGb, range.memoryGb);
	if (ask.memoryGb !== undefined && requested === undefined) return undefined;
	const least = requested !== undefined && range.memoryGbPerCpu !== undefined ? Math.max(ask.cpus ?? 0, requested / range.memoryGbPerCpu) : ask.cpus;
	const cpus = least === undefined ? undefined : within(least, range.cpus);
	if (least !== undefined && cpus === undefined) return undefined;
	const floor = cpus !== undefined && range.minMemoryGbPerCpu !== undefined ? cpus * range.minMemoryGbPerCpu : undefined;
	const memoryGb = floor === undefined ? requested : within(Math.max(requested ?? 0, floor), range.memoryGb);
	if (floor !== undefined && memoryGb === undefined) return undefined;
	return { via: "range", ...(cpus === undefined ? {} : { cpus }), ...(memoryGb === undefined ? {} : { memoryGb }) };
}

/**
 * The size `ask` gets from `catalog` (a provider's, `label` naming it), or why it can't, in one sentence. By name: that
 * named size. By CPUs and memory, at least: the range's, rounded up to what it takes (more CPUs where its memory a CPU
 * is capped), else the smallest named size that holds both (fewest CPUs, then least memory, then the default). A provider with no
 * catalog takes none asked for (`unsized`: why, in its words).
 */
export function sizeFit(ask: SizeAsk, catalog: SizeCatalog, label: string, unsized?: string): { fit: SizeFit } | { reason: string } {
	if (!asksSize(ask)) return { fit: { via: "default" } };
	if (catalog.range === undefined && catalog.types.length === 0) return { reason: `${label} gives each computer the size it makes${unsized ? `: ${unsized}` : "; it declares no sizes to pick among"}` };
	if (ask.size !== undefined) {
		const named = catalog.types.find((one) => one.name === ask.size);
		if (named === undefined) return { reason: `${label} has no size ${JSON.stringify(ask.size)}: its sizes are ${catalogWords(catalog) || "none by name"}` };
		const { via, ...size } = named;
		return { fit: { via, ...size } };
	}
	if (catalog.range) {
		const fit = rangeFit(ask, catalog.range);
		if (fit) return { fit };
	}
	const holds = catalog.types
		.filter((one) => (ask.cpus === undefined || one.cpus >= ask.cpus) && (ask.memoryGb === undefined || one.memoryGb >= ask.memoryGb))
		// On a tie, the default size: it starts from the provider's default image, with nothing pinned.
		.sort((a, b) => a.cpus - b.cpus || a.memoryGb - b.memoryGb || Number(b.via === "default") - Number(a.via === "default"));
	const smallest = holds[0];
	if (smallest !== undefined) {
		const { via, ...size } = smallest;
		return { fit: { via, ...size } };
	}
	const asked = [ask.cpus === undefined ? "" : `${ask.cpus} CPUs`, ask.memoryGb === undefined ? "" : gb(ask.memoryGb)].filter(Boolean).join(" with ");
	return { reason: `${label} gives no computer of ${asked} or more: its sizes are ${catalogWords(catalog)}` };
}

/** Why a descriptor's `sizes` is not a catalog for each kind it names, in words; none when it is. */
export function providerSizesProblems(sizes: unknown): string[] {
	if (sizes === undefined) return [];
	if (typeof sizes !== "object" || sizes === null || Array.isArray(sizes)) return [`sizes is an object by kind: {${SIZED_KINDS.join("?, ")}?}`];
	const extra = Object.keys(sizes).filter((key) => !(SIZED_KINDS as readonly string[]).includes(key));
	return [
		...(extra.length ? [`sizes keeps no ${extra.join(", ")}: only a ${SIZED_KINDS.join(" or a ")} is sized`] : []),
		...SIZED_KINDS.flatMap((kind) => sizesProblems((sizes as Record<string, unknown>)[kind], `sizes.${kind}`)),
	];
}

/** Why `sizes` (at `at`) is not a catalog, in words; none when it is. */
export function sizesProblems(sizes: unknown, at = "sizes"): string[] {
	if (sizes === undefined) return [];
	if (typeof sizes !== "object" || sizes === null || Array.isArray(sizes)) return [`${at} is an object: {range?, types?, default?}`];
	const s = sizes as Record<string, unknown>;
	const problems: string[] = [];
	const extra = Object.keys(s).filter((key) => !["range", "types", "default"].includes(key));
	if (extra.length) problems.push(`${at} keeps no ${extra.join(", ")}: range, types or default`);
	const bounds = (value: unknown): boolean => {
		const b = value as Record<string, unknown> | null;
		return typeof b === "object" && b !== null && typeof b.least === "number" && typeof b.most === "number" && b.least > 0 && b.most >= b.least && Number.isFinite(b.most) && (b.whole === undefined || typeof b.whole === "boolean")
			&& (b.step === undefined || (!b.whole && typeof b.step === "number" && Number.isFinite(b.step) && b.step > 0));
	};
	if (s.range !== undefined) {
		const r = s.range as Record<string, unknown> | null;
		if (typeof r !== "object" || r === null || !bounds(r.cpus) || !bounds(r.memoryGb) || (r.memoryGbPerCpu !== undefined && !(typeof r.memoryGbPerCpu === "number" && r.memoryGbPerCpu > 0))) problems.push("sizes.range is {cpus, memoryGb}, each {least, most, whole?, step?} with 0 < least <= most, and memoryGbPerCpu? above 0".replace("sizes.", `${at}.`));
		else if (r.minMemoryGbPerCpu !== undefined && !(typeof r.minMemoryGbPerCpu === "number" && Number.isFinite(r.minMemoryGbPerCpu) && r.minMemoryGbPerCpu > 0 && (typeof r.memoryGbPerCpu !== "number" || r.minMemoryGbPerCpu <= r.memoryGbPerCpu))) problems.push(`${at}.range.minMemoryGbPerCpu must be positive and at most memoryGbPerCpu`);
	}
	const typeProblem = (one: unknown): boolean => {
		const t = one as Record<string, unknown> | null;
		return typeof t !== "object" || t === null || typeof t.name !== "string" || t.name.trim() === "" || t.name !== t.name.trim() || !(typeof t.cpus === "number" && t.cpus > 0) || !(typeof t.memoryGb === "number" && t.memoryGb > 0) || (t.diskGb !== undefined && !(typeof t.diskGb === "number" && t.diskGb > 0)) || (t.usdPerHour !== undefined && !(typeof t.usdPerHour === "number" && Number.isFinite(t.usdPerHour) && t.usdPerHour >= 0));
	};
	if (s.types !== undefined) {
		if (!Array.isArray(s.types) || s.types.length === 0 || s.types.some(typeProblem)) problems.push(`${at}.types is a list of named sizes, each {name, cpus, memoryGb, diskGb?} above 0 and usdPerHour? a finite list price, 0 or more`);
		else if (new Set(s.types.map((one: { name: string }) => one.name)).size !== s.types.length) problems.push(`two of ${at}.types have one name`);
	}
	if (s.default !== undefined && typeProblem(s.default)) problems.push(`${at}.default is a named size {name, cpus, memoryGb, diskGb?, usdPerHour?}`);
	return problems;
}
