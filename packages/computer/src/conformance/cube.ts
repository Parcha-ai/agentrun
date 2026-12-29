// Cube Sandbox for the conformance CLI: `pnpm --filter @parcha/agentrun-computer run conformance --provider cube`. It
// makes real sandboxes on a Cube cluster you run, so it runs only with AGENTRUN_COMPUTER_LIVE_CUBE=1 and that cluster's
// settings under COMPUTER_CUBE_* (never the CUBE_* names, which may point at another cluster). Every computer of a run has
// a deadline of at most 30 minutes; Cube's own timer is off, so the runner's sweep by the run's label is what ends any a
// failed case leaves.
import { type CubeOptions, type CubeProvider, create } from "../cube.js";
import { type Env, type HostedModuleOptions, hostedModule, keyPrint, kindFrom, lifetimeFromEnv, requiredSecret, setOptions } from "./module-kit.js";

export { CONFORMANCE_MAX_LIFETIME_MS } from "./module-kit.js";

export const CUBE_ENV = {
	live: "AGENTRUN_COMPUTER_LIVE_CUBE",
	/** apiKey, required: the key the cluster's API server takes. */
	key: "COMPUTER_CUBE_API_KEY",
	/** apiUrl, required: the API server's https URL. */
	apiUrl: "COMPUTER_CUBE_API_URL",
	/** domain, required: the domain CubeProxy serves each sandbox under. */
	domain: "COMPUTER_CUBE_SANDBOX_DOMAIN",
	/** template, required: the template every computer of the run starts from, registered from the box image. */
	template: "COMPUTER_CUBE_TEMPLATE_ID",
	/** arch: amd64 (default) or arm64, the cluster's machines'. */
	arch: "COMPUTER_CUBE_ARCH",
	/** daemonPath: the daemon binary; default this package's dist/computerd-linux-<arch>. */
	daemon: "COMPUTER_CUBE_DAEMON",
	/** kind: linux (default) or desktop. */
	kind: "COMPUTER_CUBE_KIND",
	/** maxLifetimeMs: the cap, in ms; default a day. A run takes it when it is under 30 minutes, else 30 minutes. */
	maxLifetimeMs: "COMPUTER_CUBE_MAX_LIFETIME_MS",
	/** daemonUser: uid:gid the daemon runs as; default 2510:2510. */
	user: "COMPUTER_CUBE_USER",
} as const;

export const ENV = CUBE_ENV;

/** What this module reads from the environment: the cluster's four settings, and each other option whose name is set. */
export type CubeSettings = Pick<CubeOptions, "apiKey" | "apiUrl" | "domain" | "template" | "arch" | "daemonPath" | "daemonUser" | "kind" | "maxLifetimeMs">;

/** Each setting this module needs, by name: throws in words naming the first one unset, never echoing a key. */
function required(env: Env, name: string, what: string): string {
	const value = env[name];
	if (!value) throw new Error(`${name} is not set: the Cube conformance module needs ${what}`);
	return value;
}

/**
 * The provider's options this module reads from env, each only when its name is set; throws in words without the key or
 * one of the cluster's settings, or while E2B_SANDBOX_URL is set there (the SDK would send every sandbox call to it),
 * never echoing a key.
 */
export function settingsFromEnv(env: Env = process.env): CubeSettings {
	const apiKey = requiredSecret(env, CUBE_ENV.key, "the key a Cube API server takes");
	if (env.E2B_SANDBOX_URL) throw new Error("the Cube Sandbox provider refuses to start while E2B_SANDBOX_URL is set: the SDK would send every call into a sandbox there. Unset it");
	const apiUrl = required(env, CUBE_ENV.apiUrl, "the cluster's API server URL");
	const domain = required(env, CUBE_ENV.domain, "the domain the cluster serves its sandboxes under");
	const template = required(env, CUBE_ENV.template, "a template registered from the box image");
	const set = setOptions(env, { arch: CUBE_ENV.arch, daemonPath: CUBE_ENV.daemon, daemonUser: CUBE_ENV.user });
	const lifetime = lifetimeFromEnv(env, CUBE_ENV.maxLifetimeMs, "86400000 (a day)");
	return { apiKey, apiUrl, domain, template, ...(set as Pick<CubeSettings, "arch" | "daemonPath" | "daemonUser">), ...kindFrom(env, CUBE_ENV.kind), ...lifetime };
}

export const conformanceNotes: string[] = [
	"cube: a Cube cluster you run. Every sandbox is made with Cube's idle timer off (timeout -1), so lifetime is the janitor's, by the deadline label, capped at 30 minutes for the run; the deadline can't move (Cube keeps no label change), so extend is skipped. The daemon is a child of Cube's envd, started as a background command; network none is no internet access and no public traffic; no stream() (a screen is streamed through agentrun), so screen.stream is skipped.",
];

export interface CubeModuleOptions extends HostedModuleOptions, Pick<CubeOptions, "Sandbox" | "daemonPath" | "timeouts" | "onNote"> {}

export const { createProvider, createDriftedProvider, createHost, sweepScope } = hostedModule<CubeModuleOptions, CubeSettings, CubeProvider>({
	live: { name: CUBE_ENV.live, what: "the Cube conformance module makes real sandboxes", whose: "a cluster you run" },
	settingsFromEnv,
	create,
	host: ["Sandbox"],
	run: ["timeouts", "onNote"],
	runDefined: ["daemonPath"],
	// A before file listed with another cluster or key would make every computer there read as new, so the sweep refuses it.
	scope: ({ apiKey, apiUrl }) => `the Cube cluster at ${new URL(apiUrl).origin}, with the key ${keyPrint(apiKey)}`,
});

/** The template every computer of the run starts from: COMPUTER_CUBE_TEMPLATE_ID's, the one the provider's prepareImage answers. */
export function conformanceImage({ env = process.env }: Pick<CubeModuleOptions, "env"> = {}): string {
	return required(env, CUBE_ENV.template, "a template registered from the box image");
}
