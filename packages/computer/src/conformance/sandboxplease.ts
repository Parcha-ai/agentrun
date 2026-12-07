// SandboxPlease for the conformance CLI: `pnpm --filter @parcha/agentrun-computer run conformance --provider sandboxplease`.
// It makes real sandboxes, which bill until deleted, so it runs only with AGENTRUN_COMPUTER_LIVE_SANDBOXPLEASE=1 and your
// own key, under COMPUTER_SANDBOXPLEASE_API_KEY (never SANDBOXPLEASE_API_KEY, which may hold another account's key). Every
// computer of a run has a deadline of at most 30 minutes, and SandboxPlease's own timer ends it 5 minutes past that.
import { SANDBOXPLEASE_IMAGE } from "../descriptors/sandboxplease.js";
import { httpsBase } from "../hosted/rest.js";
import { create, DEFAULT_API_URL, type SandboxPleaseProvider, type SandboxPleaseProviderOptions } from "../sandboxplease.js";
import { type Env, type HostedModuleOptions, hostedModule, keyPrint, requiredSecret, setOptions } from "./module-kit.js";

export { CONFORMANCE_MAX_LIFETIME_MS } from "./module-kit.js";

export const SANDBOXPLEASE_ENV = {
	live: "AGENTRUN_COMPUTER_LIVE_SANDBOXPLEASE",
	/** apiKey, required: the SandboxPlease API key. */
	key: "COMPUTER_SANDBOXPLEASE_API_KEY",
	/** apiUrl: the REST API, ending in /v1; default https://api.sandboxplease.com/v1. */
	apiUrl: "COMPUTER_SANDBOXPLEASE_API_URL",
	/** sandbox: where each sandbox runs, "auto" (default), a provider id ("e2b") or a provider and size ("e2b/standard"). */
	sandbox: "COMPUTER_SANDBOXPLEASE_SANDBOX",
	/** The template every computer of the run starts from; default sandboxplease/base. */
	image: "COMPUTER_SANDBOXPLEASE_IMAGE",
	/** daemonPath: the daemon binary; default this package's dist/computerd-linux-amd64. */
	daemon: "COMPUTER_SANDBOXPLEASE_DAEMON",
} as const;

export const ENV = SANDBOXPLEASE_ENV;

/** What this module reads from the environment: the key, and each other option whose name is set. */
export type SandboxPleaseSettings = Pick<SandboxPleaseProviderOptions, "apiKey" | "apiUrl" | "sandbox" | "daemonPath">;

/** The provider's options this module reads from env, each only when its name is set; throws in words without the key, never echoing it. */
export function settingsFromEnv(env: Env = process.env): SandboxPleaseSettings {
	const apiKey = requiredSecret(env, SANDBOXPLEASE_ENV.key, "a SandboxPlease API key");
	return { apiKey, ...setOptions(env, { apiUrl: SANDBOXPLEASE_ENV.apiUrl, sandbox: SANDBOXPLEASE_ENV.sandbox, daemonPath: SANDBOXPLEASE_ENV.daemon }) };
}

export const conformanceNotes: string[] = [
	"sandboxplease: every computer is a SandboxPlease sandbox (on the provider COMPUTER_SANDBOXPLEASE_SANDBOX names, else the router's pick) whose own timer is set to the adapter's backstop; the daemon runs detached as a child of one exec, its stdin a fifo written one exec at a time and its output streamed by tail -f from the byte read to; labels are a root-owned file in the sandbox; lifetime is the janitor's, by the deadline label, capped at 30 minutes for the run. Network none, open and a list are init's. The run's folder is a synced folder; no Archil mount and no desktop.",
];

export interface SandboxPleaseModuleOptions extends HostedModuleOptions, Pick<SandboxPleaseProviderOptions, "fetch" | "daemonPath" | "timeouts" | "onNote"> {}

export const { createProvider, createDriftedProvider, createHost, sweepScope } = hostedModule<SandboxPleaseModuleOptions, SandboxPleaseSettings, SandboxPleaseProvider>({
	live: { name: SANDBOXPLEASE_ENV.live, what: "the SandboxPlease conformance module makes real sandboxes, which bill until deleted", whose: "your own key" },
	settingsFromEnv,
	create,
	host: ["fetch", "daemonPath", "timeouts"],
	run: ["onNote"],
	// The key's account, the key named by its sha256 prefix alone.
	scope: ({ apiKey, apiUrl }) => `the SandboxPlease account of the key ${keyPrint(apiKey)} at ${httpsBase(apiUrl ?? DEFAULT_API_URL, `the SandboxPlease API URL (${SANDBOXPLEASE_ENV.apiUrl})`)}`,
});

/** The template every computer of the run starts from: COMPUTER_SANDBOXPLEASE_IMAGE, else sandboxplease/base. */
export async function conformanceImage({ env = process.env }: Pick<SandboxPleaseModuleOptions, "env"> = {}): Promise<string> {
	return env[SANDBOXPLEASE_ENV.image] || SANDBOXPLEASE_IMAGE;
}
