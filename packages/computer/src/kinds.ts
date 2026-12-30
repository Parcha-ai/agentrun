// The kind registry: the computer an agent is given, its setting kind, and the providers Settings offers for it. Two
// axes: the machine kind is the protocol's (capabilities().kind, KIND_SHAPES); the setting kind is what an agent is
// given in Settings, `computer: { kind, provider? }`, as machine kinds and capability groups. Whether a provider serves
// a setting kind is computed from its capabilities alone (serves), never kept beside them: a provider that drops a
// group stops serving the kind. The model's tools are not here: they live in the kernel's tool registry, keyed by
// these groups.
// The providers Settings offers (PROVIDERS) are derived from the providers' descriptors (descriptor.ts), each declared
// once in its descriptor module: loading this loads descriptors (data) alone, never a provider module or a vendor SDK.
// The setting kinds themselves (SETTING_KINDS) are a leaf of their own, setting-kinds.ts, which descriptor.ts reads too.
import { derivedMounts, type ProviderDescriptor } from "./descriptor.js";
import { DESCRIPTORS } from "./descriptors/index.js";
import { type CallerImage, isImageSpec } from "./image-spec.js";
import type { Group, HelloResult } from "./protocol.js";
import type { ComputerCapabilities } from "./provider.js";
import type { Result } from "./result.js";
import { type ComputerSettingKind, SETTING_KIND_NAMES, SETTING_KINDS, type SettingKindSpec } from "./setting-kinds.js";
import type { SizeType } from "./sizes.js";

/**
 * The capabilities serves() and kindOf() read: one configuration a provider offers, with the GPUs it offers (Settings'
 * GPU choice), whether it keeps a computer for an agent (`persistence`, as its built provider declares it: Settings'
 * persistent choice), and what keeps its programs apart (`isolation`, as its provider built with the configuration's
 * options declares it: the router's isolation need). In a descriptor, `image` is the name an agent's setting selects it
 * by (Orgo's `windows`), the image its computer starts from, and `options` are what create() takes to build it
 * ({ os: "windows" }), beside the keys. A configuration with no image is the one a setting that names none gets, as is
 * the one whose image is the kind's defaultImage.
 */
export type KindCapabilities = Pick<ComputerCapabilities, "kind" | "groups" | "gpu" | "persistence" | "isolation" | "volumes"> & {
	readonly image?: string;
	/** Exact type for internal routing. An exact type needs a named image to pin the returned setting. */
	readonly type?: string;
	/** An exact type's size, which its pinned image fixes (Daytona's snapshot): its entry in the provider's size catalog. */
	readonly size?: Omit<SizeType, "name">;
	readonly options?: Readonly<Record<string, unknown>>;
};

/** Why capabilities do not serve a setting kind, in words; none when they do. */
export function servingRefusals(capabilities: Pick<KindCapabilities, "kind" | "groups">, kind: ComputerSettingKind): string[] {
	const spec = Object.hasOwn(SETTING_KINDS, kind) ? SETTING_KINDS[kind] : undefined;
	if (spec === undefined) return [`${JSON.stringify(kind)} is not a setting kind: ${SETTING_KIND_NAMES.join(", ")}`];
	if (spec.machineKinds.length === 0) return [`kind ${kind} is no computer: no provider serves it`];
	const refusals: string[] = [];
	if (!spec.machineKinds.includes(capabilities.kind)) refusals.push(`kind ${kind} is a ${spec.machineKinds.join(" or ")} machine, not a ${capabilities.kind} one`);
	const missing = missingGroups(spec, capabilities.groups);
	if (missing.length > 0) refusals.push(`kind ${kind} needs groups ${missing.join(", ")}, which the provider does not declare`);
	return refusals;
}

/** The groups a setting kind requires that `groups` lacks; a groups that is no list lacks them all. */
function missingGroups(spec: SettingKindSpec, groups: unknown): Group[] {
	const declared: readonly unknown[] = Array.isArray(groups) ? groups : [];
	return spec.required.filter((group) => !declared.includes(group));
}

/**
 * The groups a computer's hello must add to serve the setting kind its machine kind belongs to: the required groups
 * hello.groups lacks, for the SETTING_KINDS entry whose machineKinds holds hello.kind. Empty when it serves that kind.
 * A desktop that declares no input.pointer can't be given to an agent, so serve refuses it at connect and pairing, and
 * health.kind-served fails a driver whose hello says so.
 */
export function kindServed(hello: Pick<HelloResult, "kind" | "groups">): Group[] {
	const kind = SETTING_KIND_NAMES.find((name) => SETTING_KINDS[name].machineKinds.includes(hello.kind));
	if (kind === undefined) return [];
	return missingGroups(SETTING_KINDS[kind], hello.groups);
}

/** Whether a provider with these capabilities serves the kind: its machine kind is one of the kind's, and it declares every required group. */
export function serves(capabilities: Pick<KindCapabilities, "kind" | "groups">, kind: ComputerSettingKind): boolean {
	return servingRefusals(capabilities, kind).length === 0;
}

/** The setting kind these capabilities serve, or undefined when they serve none. Machine kinds are apart, so at most one. */
export function kindOf(capabilities: Pick<KindCapabilities, "kind" | "groups">): ComputerSettingKind | undefined {
	return SETTING_KIND_NAMES.find((kind) => serves(capabilities, kind));
}

/** The images a kind's configurations offer by name (`serving`: those that serve it), the kind's default first when it is one. */
export function imagesOf(serving: readonly Pick<KindCapabilities, "image">[], defaultImage: string | undefined): string[] {
	const names = [...new Set(serving.flatMap((one) => (one.image === undefined ? [] : [one.image])))];
	return defaultImage !== undefined && names.includes(defaultImage) ? [defaultImage, ...names.filter((name) => name !== defaultImage)] : names;
}

/**
 * The configuration a setting selects among a kind's (`serving`): the one its image names; with none named, the one
 * whose image is the kind's default, else one with no image, else the first. Undefined when the image names none.
 */
export function configurationOf<Configuration extends Pick<KindCapabilities, "image">>(serving: readonly Configuration[], image: string | undefined, defaultImage: string | undefined): Configuration | undefined {
	if (image !== undefined) return serving.find((one) => one.image === image);
	return serving.find((one) => defaultImage !== undefined && one.image === defaultImage) ?? serving.find((one) => one.image === undefined) ?? serving[0];
}

/**
 * A provider as Settings shows it: its descriptor's data (descriptor.ts documents each field), with `mounts` derived
 * (derivedMounts: sync added where a configuration takes it; [] cannot mount the run's folder), and `kinds`, the setting
 * kinds its capabilities serve (serves), never written by hand. `namedImage`: the image the operator names here by the
 * descriptor's imageEnv (E2B's AGENTRUN_E2B_TEMPLATE, Daytona's AGENTRUN_DAYTONA_SNAPSHOT), which every computer of the
 * provider starts from; only a server's view of the entry has it (serve's registryHere), never a descriptor.
 */
export type ProviderEntry = Omit<ProviderDescriptor, "load"> & { readonly kinds: readonly ComputerSettingKind[]; readonly namedImage?: string };

/** The image a setting's configuration is selected by on `entry` (configurationOf): none where the setting names the
 *  image the operator names here (namedImage), so it selects as one that names none; else the setting's. */
export const selectingImage = (entry: Pick<ProviderEntry, "namedImage">, image: string | undefined): string | undefined => (image !== undefined && image === entry.namedImage ? undefined : image);

/** The image a computer of `kind` on `entry`'s `configuration` starts from, as serve's spec names it for a vendor's
 *  computer (computer-deps.ts computerSpecOf): the configuration's own image, else the operator's here (namedImage),
 *  else the kind's default; undefined for a vendor that prepares its own. Not a local provider's (Docker's), whose
 *  image is the owner's setting. */
export const startingImage = (entry: Pick<ProviderEntry, "namedImage" | "defaultImage">, configuration: Pick<KindCapabilities, "image">, kind: ComputerSettingKind): string | undefined =>
	configuration.image ?? entry.namedImage ?? entry.defaultImage?.[kind];

/** The image a GPU computer of `configuration` whose caller names none starts from, `image` being the one it would
 *  start from without GPUs (startingImage's): where the provider makes GPU computers from some images alone
 *  (gpu.images: Daytona's GPU snapshot or its default) and `image` is not among them, the first of them, the provider's
 *  own GPU image; else `image`. So the operator's box snapshot (AGENTRUN_DAYTONA_SNAPSHOT) is never a GPU computer's. */
export const gpuStartingImage = (configuration: Pick<KindCapabilities, "gpu">, image: string | undefined): string | undefined => {
	const images = configuration.gpu?.images;
	return images === undefined || images.length === 0 || (image !== undefined && images.includes(image)) ? image : images[0];
};

/**
 * The configuration `image` (a setting's, a held computer's needs) selects among a kind's (`serving`) on `entry`, and
 * the image its computer starts from in place of the configuration's where the caller gives one (`caller`). A name a
 * configuration has selects it (configurationOf, the operator's here selecting as none does), and none the kind's
 * default. Another name, for a sandbox of a provider that takes its caller's images (entry.images), selects the default
 * configuration and is the caller's; a spec likewise where that provider builds them, else why not in words; either,
 * where a server refuses them (entry.images.refused: its machines dial it), refused in those words. Undefined
 * where the name selects nothing: the caller says so in its own words, naming the images there are.
 */
export function imageChoice<Configuration extends Pick<KindCapabilities, "image">>(
	entry: Pick<ProviderEntry, "label" | "namedImage" | "defaultImage" | "images">,
	serving: readonly Configuration[],
	image: CallerImage | undefined,
	kind: ComputerSettingKind,
): { configuration: Configuration; caller?: CallerImage } | { reason: string } | undefined {
	const takes = kind === "sandbox" ? entry.images : undefined;
	if (isImageSpec(image)) {
		if (kind !== "sandbox") return { reason: `only a sandbox starts from an image built from a spec, not a ${kind}` };
		if (takes?.builds !== true) return { reason: `${entry.label} builds no image from a spec${takes ? `: it starts from ${takes.names}` : `: its ${kind} starts from its own images alone`}` };
		if (takes.refused !== undefined) return { reason: takes.refused };
		const configuration = configurationOf(serving, undefined, entry.defaultImage?.[kind]);
		return configuration === undefined ? undefined : { configuration, caller: image };
	}
	const named = configurationOf(serving, image === undefined ? undefined : selectingImage(entry, image), entry.defaultImage?.[kind]);
	if (named !== undefined) return { configuration: named };
	if (image === undefined || takes === undefined) return undefined;
	// A server whose machines of it dial it takes none of the caller's images (descriptor.ts dialImages).
	if (takes.refused !== undefined) return { reason: takes.refused };
	const configuration = configurationOf(serving, undefined, entry.defaultImage?.[kind]);
	return configuration === undefined ? undefined : { configuration, caller: image };
}

/** The images a setting of `kind` may name on `entry` (`serving`: its configurations that serve the kind): the operator's
 *  here first (namedImage), then the configurations' (imagesOf). */
export const imageChoicesOf = (entry: Pick<ProviderEntry, "namedImage" | "defaultImage">, serving: readonly Pick<KindCapabilities, "image">[], kind: ComputerSettingKind): string[] =>
	[...new Set([...(entry.namedImage === undefined ? [] : [entry.namedImage]), ...imagesOf(serving, entry.defaultImage?.[kind])])];

/** A descriptor as Settings shows it: its data, and the setting kinds its capabilities serve, derived by serves(), without
 *  those it says it gives no agent (unserved). */
export function entryOf(descriptor: ProviderDescriptor): ProviderEntry {
	const { load: _load, ...data } = descriptor;
	return { ...data, mounts: derivedMounts(descriptor), kinds: SETTING_KIND_NAMES.filter((kind) => descriptor.unserved?.[kind] === undefined && descriptor.capabilities.some((one) => serves(one, kind))) };
}

/** Every provider Settings offers: each built-in descriptor (descriptors/index.ts), as entryOf gives it. */
export const PROVIDERS: readonly ProviderEntry[] = DESCRIPTORS.map(entryOf);

/** What testConnection is given: the provider's keys by their serve-side names, and the caller's signal. */
export interface TestConnectionOptions {
	keys: Readonly<Record<string, string>>;
	signal?: AbortSignal;
}

/**
 * Settings' "test connection": ONE account-level read with the given keys (a list by label, the vendor's whoami) that
 * never creates a computer, so it never spends. ok with words on what it read; else unauthorized, unreachable, refused
 * or another code, the message never carrying a key. A full live check (create, then the kind's conformance) is the QA
 * board's, not this.
 */
export type TestConnection = (providerId: string, options: TestConnectionOptions) => Promise<Result<{ detail: string }>>;
