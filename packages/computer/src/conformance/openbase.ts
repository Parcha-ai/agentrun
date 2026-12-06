// OpenBase for the conformance CLI: `pnpm --filter @parcha/agentrun-computer run conformance --provider openbase --kind browser`.
// It makes a real session on an OpenBase server, so it runs only with AGENTRUN_COMPUTER_LIVE_OPENBASE=1, the server's
// https: URL under COMPUTER_OPENBASE_API_URL and its key under COMPUTER_OPENBASE_API_KEY, never OPENBASE_API_KEY, which
// may hold another project's key.
import { BROWSER_IMAGE } from "../descriptors/shared.js";
import { create, type OpenBaseProvider, type OpenBaseProviderOptions } from "../openbase.js";
import { type Env, requiredSecret, requireLive } from "./module-kit.js";

export const OPENBASE_ENV = {
	live: "AGENTRUN_COMPUTER_LIVE_OPENBASE",
	/** apiKey, required: an OpenBase API key for the project the sessions are made in. */
	key: "COMPUTER_OPENBASE_API_KEY",
	/** apiUrl, required: the OpenBase server, https:. */
	url: "COMPUTER_OPENBASE_API_URL",
} as const;

export const ENV = OPENBASE_ENV;

/** What this module reads from the environment: the key and the server's URL. */
export type OpenBaseSettings = Pick<OpenBaseProviderOptions, "apiKey" | "apiUrl">;

/** The provider's options this module reads from env; throws in words without the key or the URL, never echoing a key. */
export function settingsFromEnv(env: Env = process.env): OpenBaseSettings {
	const apiKey = requiredSecret(env, OPENBASE_ENV.key, "an OpenBase API key");
	const apiUrl = env[OPENBASE_ENV.url]?.trim();
	if (!apiUrl) throw new Error(`set ${OPENBASE_ENV.url} to your OpenBase server's https: URL`);
	return { apiKey, apiUrl };
}

export const conformanceNotes: string[] = [
	"openbase: one session for the whole run, released by its last case (browser.release) and again at the run's end. OpenBase keeps a session's downloads and recording; the suite does not test them.",
];

export interface OpenBaseModuleOptions extends Pick<OpenBaseProviderOptions, "fetch" | "sleep" | "confirm"> {
	env?: Env;
}

/** The image every computer of the run asks for: the server's Chromium. */
export function conformanceImage(): string {
	return BROWSER_IMAGE;
}

/** The provider the CLI runs; throws in words without the live switch, the key or the URL. */
export async function createProvider({ env = process.env, ...transport }: OpenBaseModuleOptions = {}): Promise<OpenBaseProvider> {
	requireLive(env, OPENBASE_ENV.live, "the OpenBase conformance module makes a real session on your OpenBase server", "a key for a project on that server");
	return create({ ...settingsFromEnv(env), ...transport });
}
