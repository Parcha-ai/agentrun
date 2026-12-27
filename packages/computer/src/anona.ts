// Anona Compute: sandboxes on Anona's microVMs, through E2B's API. Anona speaks it, so this is E2B's host (./e2b.ts) at
// Anona's domain, every call through the same `e2b` package, with the three things Anona's templates change: a Linux
// sandbox from the `base` template by default, /opt root's alone beside E2B's paths (a template there lets the sandbox user
// own it), and a network block that states egress (an empty denyOut), since on a create from the seed snapshot Anona keeps
// the seed's network policy unless the block itself states egress. Nothing else is Anona's own.
import { ANONA, ANONA_TEMPLATE } from "./descriptors/anona.js";
import { createFor, E2BProvider, type E2BOptions, type E2BProviderOptions, type E2BVariant } from "./e2b.js";

export { ANONA_TEMPLATE } from "./descriptors/anona.js";

/** Anona Compute's domain: its API is https://api.compute.anonalabs.com unless apiUrl names another. */
export const ANONA_DOMAIN = "compute.anonalabs.com";

/** What Anona changes of E2B's host (E2BVariant). */
const ANONA_VARIANT: E2BVariant = {
	descriptor: ANONA,
	domain: ANONA_DOMAIN,
	template: () => ANONA_TEMPLATE,
	kind: "linux",
	rootOnly: ["/opt"],
	bake: true,
	builds: false,
	egressInNetwork: true,
};

/** The Anona provider's options: E2B's, less the ones Anona has no use for (exec is its one way in, and it builds no image). */
export type AnonaProviderOptions = Omit<E2BProviderOptions, "connect" | "Template" | "bake" | "kind"> & {
	/** linux, the one kind Anona declares. */
	kind?: "linux";
};

/** What create() takes: the provider's options, the SDK's Sandbox class optional (default the host's e2b package's). */
export type AnonaOptions = Omit<AnonaProviderOptions, "Sandbox"> & { Sandbox?: E2BOptions["Sandbox"] };

/** Computers that are Anona Compute sandboxes: E2B's provider with Anona's variant. */
export class AnonaProvider extends E2BProvider {
	override readonly id = "anona";

	constructor(options: AnonaProviderOptions) {
		super(options, ANONA_VARIANT);
	}
}

/** An AnonaProvider from its options alone: the key is options.apiKey and nowhere else, and it reads no environment. */
export async function create(options: AnonaOptions): Promise<AnonaProvider> {
	return createFor(ANONA_VARIANT, (made) => new AnonaProvider(made as AnonaProviderOptions), options);
}

/** The conformance CLI's module for Anona Compute. */
export const conformance = () => import("./conformance/anona.js");
