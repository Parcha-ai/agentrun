// The Archil browser for the conformance CLI: `pnpm --filter @parcha/agentrun-computer run conformance --provider
// archil-browser`. It makes a real, billed sandbox from the published browser image, under COMPUTER_ARCHIL_BROWSER_API_KEY
// (never ARCHIL_API_KEY), in the region COMPUTER_ARCHIL_BROWSER_REGION names.
import { type ArchilBrowserOptions, type ArchilBrowserProvider, create } from "../archil-browser.js";
import { BROWSER_IMAGE } from "../descriptors/shared.js";
import { type Env, requiredSecret, requireLive, setOptions } from "./module-kit.js";

export const ENV = {
	live: "AGENTRUN_COMPUTER_LIVE_ARCHIL_BROWSER",
	/** apiKey, required: the Archil account's API key. */
	key: "COMPUTER_ARCHIL_BROWSER_API_KEY",
	/** region, required: the region its sandboxes are in, such as aws-us-east-1. */
	region: "COMPUTER_ARCHIL_BROWSER_REGION",
	/** image: a public OCI image in place of the published one, such as a test build of browser/Dockerfile. */
	image: "COMPUTER_ARCHIL_BROWSER_IMAGE",
} as const;

/** The provider's options this module reads from env; throws in words without the key or the region, never echoing the key. */
export function settingsFromEnv(env: Env = process.env): Pick<ArchilBrowserOptions, "apiKey" | "region" | "image"> {
	const apiKey = requiredSecret(env, ENV.key, "the Archil account's API key");
	const region = env[ENV.region];
	if (!region) throw new Error(`set ${ENV.region} to the region its sandboxes are in, such as aws-us-east-1`);
	return { apiKey, region, ...setOptions(env, { image: ENV.image }) };
}

export const conformanceNotes: string[] = ["archil-browser: one browser for the whole run, which may reach example.com alone; its sandbox is deleted by its last case (browser.release) and again at the run's end."];

export interface ArchilBrowserModuleOptions extends Pick<ArchilBrowserOptions, "Archil" | "resolve" | "fetch" | "sleep" | "confirm"> {
	env?: Env;
}

export function conformanceImage(): string {
	return BROWSER_IMAGE;
}

/** The provider the CLI runs; throws in words without the live switch, or when a setting is missing. */
export async function createProvider({ env = process.env, ...seams }: ArchilBrowserModuleOptions = {}): Promise<ArchilBrowserProvider> {
	requireLive(env, ENV.live, "the Archil browser conformance module makes a real, billed sandbox", "a key for an account you can bill");
	return create({ ...settingsFromEnv(env), ...seams });
}
