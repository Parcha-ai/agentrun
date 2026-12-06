// OpenBase as a computer of kind browser: each computer is an OpenBase session, a Chromium in its own container or Pod
// on the operator's own machines. OpenBase answers the Browserbase v1 API (its spec/COVERAGE.md), so this provider is
// BrowserbaseProvider in OpenBase's dialect: the same calls, labels in userMetadata, idempotent create, release read
// back, contexts as profiles and the session's downloads. What differs (BrowserbaseDialect):
//
// - The server is the operator's: OPENBASE_BASE_URL names it, https: only, and has no default. A session's CDP URL must
//   be wss: on that same host or a subdomain of it, so the pin Browserbase's provider keeps on browserbase.com is kept
//   on the operator's host here: a session whose connectUrl names another host is never handed over.
// - Stealth is OpenBase's advancedStealth. OpenBase solves no CAPTCHA and refuses verified and solveCaptchas, so
//   neither is sent.
// - No project id and no gateway variables: the key names the project.
// - Each session is its own container (Docker) or Pod (Kubernetes): isolation container.
// - sessionUsage reads the session's own record, as Browserbase's: startedAt, endedAt and proxyBytes.
import type { BrowserComputerProvider } from "./browser.js";
import { BrowserbaseProvider, type BrowserbaseProviderOptions, type BrowserbaseDialect } from "./browserbase.js";
import { OPENBASE } from "./descriptors/openbase.js";
import { httpsBase } from "./hosted/rest.js";
import type { ComputerProvider } from "./provider.js";

/** The options an OpenBase provider takes: Browserbase's, less the project and the gateway, with the server's URL required. */
export interface OpenBaseProviderOptions extends Omit<BrowserbaseProviderOptions, "projectId" | "env" | "apiUrl"> {
	/** The operator's OpenBase, https: (OPENBASE_BASE_URL), such as https://openbase.example.com. */
	apiUrl?: string;
}

/** OpenBase's dialect of the Browserbase API, its CDP URLs pinned to the host of `apiUrl`. */
export function openbaseDialect(apiUrl: string): BrowserbaseDialect {
	const base = httpsBase(apiUrl, "the OpenBase API URL");
	return {
		id: OPENBASE.id,
		name: OPENBASE.label,
		cdpHost: new URL(base).hostname.toLowerCase(),
		stealth: "advanced",
		settleMs: OPENBASE.profiles.settleMs,
		isolation: "container",
		gateway: false,
	};
}

/** Computers that are OpenBase sessions. */
export class OpenBaseProvider extends BrowserbaseProvider implements ComputerProvider, BrowserComputerProvider {
	/** The dialect's id, which the provider reports and its descriptor is registered under. */
	override readonly id = "openbase";
	constructor({ apiUrl, ...options }: OpenBaseProviderOptions) {
		if (typeof apiUrl !== "string" || apiUrl.trim() === "") throw new Error("set options.apiUrl to your OpenBase server's https: URL (OPENBASE_BASE_URL): OpenBase runs where you run it, so there is no default");
		super({ ...options, apiUrl: apiUrl.trim() }, openbaseDialect(apiUrl.trim()));
	}
}

/**
 * The provider, built from its options alone, the key and the server's URL included; it reads no environment, and throws
 * in words when either is missing, never echoing a key.
 */
export function create(options: OpenBaseProviderOptions): OpenBaseProvider {
	return new OpenBaseProvider(options ?? ({} as OpenBaseProviderOptions));
}

/** The conformance CLI's module for OpenBase: its live switch, its image and its notes. */
export const conformance = () => import("./conformance/openbase.js");
