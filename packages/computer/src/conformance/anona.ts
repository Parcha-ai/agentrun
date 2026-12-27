// Anona Compute for the conformance CLI: `pnpm --filter @parcha/agentrun-computer run conformance --provider anona`. It makes
// real sandboxes, which bill until deleted, so it runs only with AGENTRUN_COMPUTER_LIVE_ANONA=1 and your own key, under
// COMPUTER_ANONA_API_KEY (never ANONA_API_KEY, which may hold another account's key). Every computer of a run lives at most
// 30 minutes: the sandbox's timeout is its lifetime.
import { type AnonaProvider, type AnonaProviderOptions, ANONA_DOMAIN, ANONA_TEMPLATE, create } from "../anona.js";
import { httpsBase } from "../hosted/rest.js";
import { type Env, type HostedModuleOptions, hostedModule, keyPrint, lifetimeFromEnv, requiredSecret, setOptions } from "./module-kit.js";

export { CONFORMANCE_MAX_LIFETIME_MS } from "./module-kit.js";

export const ANONA_ENV = {
	live: "AGENTRUN_COMPUTER_LIVE_ANONA",
	/** apiKey, required: the Anona Compute API key. */
	key: "COMPUTER_ANONA_API_KEY",
	/** The template every computer of the run starts from; default "base". */
	template: "COMPUTER_ANONA_TEMPLATE",
	/** domain: the domain of Anona's cloud; default compute.anonalabs.com, whose API is https://api.compute.anonalabs.com. */
	domain: "COMPUTER_ANONA_DOMAIN",
	/** daemonPath: the daemon binary; default this package's dist/computerd-linux-amd64. */
	daemon: "COMPUTER_ANONA_DAEMON",
	/** daemonUser: uid:gid the daemon runs as; default 2510:2510. */
	user: "COMPUTER_ANONA_USER",
	/** maxLifetimeMs: the cap, in ms; a run takes it when it is under 30 minutes, else 30 minutes. */
	maxLifetimeMs: "COMPUTER_ANONA_MAX_LIFETIME_MS",
} as const;

export const ENV = ANONA_ENV;

/** What this module reads from the environment: the key, and each other option whose name is set. */
export type AnonaSettings = Pick<AnonaProviderOptions, "apiKey" | "domain" | "daemonPath" | "daemonUser" | "maxLifetimeMs">;

/**
 * The provider's options this module reads from env, each only when its name is set; throws in words without the key, on a
 * value it cannot read, or while E2B_SANDBOX_URL is set (the SDK would send every sandbox call to it), never echoing a key.
 */
export function settingsFromEnv(env: Env = process.env): AnonaSettings {
	const apiKey = requiredSecret(env, ANONA_ENV.key, "an Anona Compute API key");
	if (env.E2B_SANDBOX_URL) throw new Error("the Anona Compute provider refuses to start while E2B_SANDBOX_URL is set: the SDK would send every call into a sandbox there. Unset it");
	const lifetime = lifetimeFromEnv(env, ANONA_ENV.maxLifetimeMs, "1800000 (30 minutes)");
	return { apiKey, ...setOptions(env, { domain: ANONA_ENV.domain, daemonPath: ANONA_ENV.daemon, daemonUser: ANONA_ENV.user }), ...lifetime };
}

export const conformanceNotes: string[] = [
	"anona: every computer is an Anona Compute sandbox (a microVM) started from the base template unless COMPUTER_ANONA_TEMPLATE names another, through the e2b SDK against Anona's domain; the daemon is a child of the sandbox's envd, started as a background command, its upload through envd's file API; the sandbox's timeout is its lifetime, capped at 30 minutes for the run. /opt is root's alone beside E2B's paths, and create's network block states egress (an empty denyOut), since on a create from the seed snapshot Anona keeps the seed's network policy unless the block states egress. Network none, open and a list are init's. Linux only: no desktop and no Archil mount.",
];

export interface AnonaModuleOptions extends HostedModuleOptions, Pick<AnonaProviderOptions, "Sandbox" | "daemonPath" | "timeouts" | "onNote"> {}

export const { createProvider, createDriftedProvider, createHost, sweepScope } = hostedModule<AnonaModuleOptions, AnonaSettings, AnonaProvider>({
	live: { name: ANONA_ENV.live, what: "the Anona Compute conformance module makes real sandboxes, which bill until deleted", whose: "your own key" },
	settingsFromEnv,
	create,
	host: ["Sandbox"],
	run: ["timeouts", "onNote"],
	runDefined: ["daemonPath"],
	// One key is one account, and one listing covers all of it.
	scope: ({ apiKey, domain }) => `the Anona Compute account of the key ${keyPrint(apiKey)} at ${httpsBase(`https://api.${domain ?? ANONA_DOMAIN}`, `the Anona Compute domain (${ANONA_ENV.domain})`)}`,
});

/** The template every computer of the run starts from: COMPUTER_ANONA_TEMPLATE, else base. */
export function conformanceImage({ env = process.env }: Pick<AnonaModuleOptions, "env"> = {}): string {
	return env[ANONA_ENV.template] || ANONA_TEMPLATE;
}
