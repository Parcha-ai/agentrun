// The registry: id → the provider module's lazy import, derived from the built-in descriptors (descriptors/index.ts),
// so a new computer is its descriptor and its provider file, with no line here. The conformance CLI and serve resolve
// providers through it alone. Every import is lazy: loading the registry loads no provider and no vendor SDK.
// ProviderId is any id: a descriptor from outside this package (CP-3) is as much a provider as a built-in one.
//
// A provider is built from its options alone, create(options), its key included: the library reads no environment
// (README, Settings). The caller owns its settings' names: serve passes its own (DAYTONA_API_KEY, MODAL_TOKEN_ID, ...),
// and the conformance CLI's modules read their COMPUTER_<ID>_* names and pass them in.
import type { Clock, DialKit, RunFolder } from "./conformance/types.js";
import type { ProviderDescriptor } from "./descriptor.js";
import { DESCRIPTORS } from "./descriptors/index.js";
import type { MachineHost } from "./host.js";
import type { MountKind } from "./mount.js";
import type { ComputerProvider } from "./provider.js";

/** Where the conformance side reads its settings: process.env, or a record of the same shape. */
export type ProviderEnv = Readonly<Record<string, string | undefined>>;

/**
 * What a conformance module exports, the CLI's contract for a module given by path too: createProvider(), and optionally
 * createDriftedProvider() for the drift case, conformanceImage() for a run that names no image, conformanceNotes for
 * the report, conformanceConcurrency() for an account that holds fewer computers at once than the suite makes,
 * conformanceClock for a host that keeps its own time, mountFor() for the mount cases, dialKit() for a dial
 * host, and settingsFromEnv(env), the provider's options it reads from the environment by its COMPUTER_<ID>_* names,
 * with ENV, those names by role. The CLI passes each function its options, which a module may ignore.
 */
export interface ConformanceModule {
	createProvider(options?: object): ComputerProvider | Promise<ComputerProvider>;
	createDriftedProvider?(options?: object): ComputerProvider | Promise<ComputerProvider>;
	/** A fresh run folder for a mount kind the provider declares, with its outside; undefined for a kind it cannot make. */
	mountFor?(kind: MountKind, options?: object): RunFolder | undefined | Promise<RunFolder | undefined>;
	/** The run's image when --image names none; `signal` is the run's own (Ctrl-C), for one that makes or registers it. */
	conformanceImage?(options?: object, context?: { signal?: AbortSignal }): string | Promise<string>;
	conformanceNotes?: string[];
	/**
	 * The most computers the run keeps alive at once when --concurrency names none, for the test run alone (a phone
	 * account's one iPhone: 1); undefined for no cap. A case that needs more at once is skipped in words, and Core is then
	 * partial, never pass.
	 */
	conformanceConcurrency?(options?: object): number | undefined;
	/**
	 * The clock the run reads and waits on, where the provider's timers run on one other than the wall clock (a fake
	 * host's): the deadline case then waits on it rather than in real time. It reads no earlier than the clock the
	 * provider stamps a computer's deadline with. Without it, the wall clock: a vendor's provider exports none.
	 */
	conformanceClock?: Clock;
	/** For a host whose machines dial (facts.connect "dial"): the server they dial, for provider.dial-token. */
	dialKit?(options?: object): DialKit | Promise<DialKit>;
	/**
	 * A provider on the shared adapter: its MachineHost from the same settings, with no live switch, since it makes
	 * nothing by itself. The live sweep lists and deletes through it, and the exec pre-check (--exec-stream) calls its
	 * exec alone.
	 */
	createHost?(options?: object): MachineHost | Promise<MachineHost>;
	settingsFromEnv?(env?: ProviderEnv): object;
	/** Every name settingsFromEnv (and the module) reads, by role: COMPUTER_<ID>_*, or its live switch. */
	readonly ENV?: Readonly<Record<string, string>>;
}

/**
 * What every registry line resolves to: the provider file's module. Its mount kinds and configurations are its
 * descriptor's (mounts, capabilities), read without loading it.
 */
export interface ProviderModule {
	/**
	 * The provider, built from its options alone, its key included; it reads no environment, and throws in words when an
	 * option is missing or wrong, never echoing a key. Each provider file types its own options.
	 */
	create(options: object): ComputerProvider | Promise<ComputerProvider>;
	/**
	 * The module the conformance CLI runs this provider through: the settings it reads from the environment, its run's
	 * bounds, its drifted twin, its image and notes. Without one the CLI runs create()'s provider with the CLI's options,
	 * and the drift case skips.
	 */
	conformance?(): Promise<ConformanceModule>;
}

/** A provider's id: any descriptor's. The built-in ones are BuiltinProviderId. */
export type ProviderId = string;

type Builtin = (typeof DESCRIPTORS)[number];
/** The id of a provider this package holds. */
export type BuiltinProviderId = Builtin["id"];

/** Each built-in id's lazy import of its provider module: its descriptor's load(). */
export const providers = Object.fromEntries(DESCRIPTORS.map((descriptor) => [descriptor.id, descriptor.load])) as { readonly [D in Builtin as D["id"]]: D["load"] };

/** The options a built-in id's create() takes. */
export type ProviderOptions<Id extends BuiltinProviderId> = Parameters<Awaited<ReturnType<Extract<Builtin, { id: Id }>["load"]>>["create"]>[0];

/** Every built-in id, in the registry's order. */
export const providerIds: readonly BuiltinProviderId[] = DESCRIPTORS.map((descriptor) => descriptor.id);

/** Whether id names a provider this package holds. */
export function isProviderId(id: string): id is BuiltinProviderId {
	return Object.hasOwn(providers, id);
}

/** A built-in provider's descriptor, or undefined for an id this package does not hold. */
export function descriptorOf(id: string): ProviderDescriptor | undefined {
	return DESCRIPTORS.find((descriptor) => descriptor.id === id);
}

/** The provider file's module for an id; an id the registry does not hold is refused, naming the ones it does. */
export async function providerModule(id: string): Promise<ProviderModule> {
	const descriptor = descriptorOf(id);
	if (descriptor === undefined) throw new Error(`unknown computer provider ${JSON.stringify(id)}: the registry holds ${providerIds.join(", ")}`);
	return descriptor.load();
}

/** The provider for an id, built by the provider file's create() from the options given, and nothing else. */
export async function providerFor<Id extends BuiltinProviderId>(id: Id, options: ProviderOptions<Id>): Promise<ComputerProvider>;
export async function providerFor(id: ProviderId, options: object): Promise<ComputerProvider>;
export async function providerFor(id: ProviderId, options?: object): Promise<ComputerProvider> {
	return (await providerModule(id)).create(options ?? {});
}
