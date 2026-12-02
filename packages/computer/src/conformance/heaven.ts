// Heaven for the conformance CLI: `pnpm --filter @parcha/agentrun-computer run conformance --provider heaven`. It makes
// real Computers in a pool the account has bought, so it runs only with AGENTRUN_COMPUTER_LIVE_HEAVEN=1, an API key,
// the private half of an SSH key registered on the account, and the pool, under COMPUTER_HEAVEN_API_KEY,
// COMPUTER_HEAVEN_SSH_KEY and COMPUTER_HEAVEN_POOL (never HEAVEN_API_KEY, which the heaven CLI may hold for another
// account). Heaven never ends a Computer on its own: every computer of a run lives at most 30 minutes, by init's deadline
// and the janitor's label, and the run's sweep deletes what is left.
import { create, type HeavenOptions, type HeavenProvider, poolOf } from "../heaven.js";
import { type Env, type HostedModuleOptions, hostedModule, kindFrom, preparedImage, requiredSecret, setOptions } from "./module-kit.js";

export { CONFORMANCE_MAX_LIFETIME_MS } from "./module-kit.js";

export const HEAVEN_ENV = {
	live: "AGENTRUN_COMPUTER_LIVE_HEAVEN",
	/** apiKey, required: the account's API key. */
	key: "COMPUTER_HEAVEN_API_KEY",
	/** sshKey, required: the private half of an SSH key registered on the account, its contents. */
	sshKey: "COMPUTER_HEAVEN_SSH_KEY",
	/** pool, required: the pool's name or id. */
	pool: "COMPUTER_HEAVEN_POOL",
	/** The image every computer of the run starts from; default the box image's public tag (prepareImage). */
	image: "COMPUTER_HEAVEN_IMAGE",
	/** kind: linux (default) or desktop. */
	kind: "COMPUTER_HEAVEN_KIND",
	/** apiUrl: the API's root; default https://heaven.dev. */
	apiUrl: "COMPUTER_HEAVEN_API_URL",
	/** daemonPath: the daemon binary; default this package's dist/computerd-linux-amd64. */
	daemon: "COMPUTER_HEAVEN_DAEMON",
} as const;

export const ENV = HEAVEN_ENV;

export type HeavenSettings = Pick<HeavenOptions, "apiKey" | "sshKey" | "pool" | "apiUrl" | "daemonPath" | "kind">;

/** The provider's options this module reads from env, each only when its name is set; throws in words without a key, never echoing it. */
export function settingsFromEnv(env: Env = process.env): HeavenSettings {
	const apiKey = requiredSecret(env, HEAVEN_ENV.key, "a Heaven API key");
	const sshKey = requiredSecret(env, HEAVEN_ENV.sshKey, "the contents of the private half of an SSH key registered on the Heaven account");
	const pool = requiredSecret(env, HEAVEN_ENV.pool, "the name or id of the Heaven pool the Computers are made in");
	return { apiKey, sshKey, pool, ...setOptions(env, { apiUrl: HEAVEN_ENV.apiUrl, daemonPath: HEAVEN_ENV.daemon }), ...kindFrom(env, HEAVEN_ENV.kind) };
}

export const conformanceNotes: string[] = [
	"heaven: every computer is a Heaven Computer (a KVM virtual machine) in the run's pool, from the box image's public registry tag unless COMPUTER_HEAVEN_IMAGE names another, tagged agentrun, its labels deflated into its comment and tags; the daemon is a child, started over SSH through Heaven's gateway, its published host key pinned, as the Computer's name with the account's key, landing as root, and every command goes over that SSH; lifetime is the janitor's, by the deadline label, capped at 30 minutes for the run. Network none, open and a list are init's. Kind desktop (COMPUTER_HEAVEN_KIND=desktop) starts Xvfb on :0 and xfwm4 through the daemon as the tool user. No Archil mount.",
];

export interface HeavenModuleOptions extends HostedModuleOptions, Pick<HeavenOptions, "ssh2" | "fetch" | "daemonPath" | "timeouts" | "onNote" | "ssh" | "hostKey"> {}

const heaven = hostedModule<HeavenModuleOptions, HeavenSettings, HeavenProvider>({
	live: { name: HEAVEN_ENV.live, what: "the Heaven conformance module makes real Computers in a pool the account has bought", whose: "a key for an account with a pool that has room" },
	settingsFromEnv,
	create,
	host: ["ssh2", "fetch", "timeouts", "onNote", "ssh", "hostKey"],
	run: [],
	runDefined: ["daemonPath"],
	// One key and one pool: a listing covers the pool.
	scope: ({ apiKey, pool, apiUrl }) => poolOf(apiKey, pool, apiUrl),
});

export const { createProvider, createDriftedProvider, createHost, sweepScope } = heaven;

/** The image every computer of the run starts from: COMPUTER_HEAVEN_IMAGE, else the box image's public tag (prepareImage). */
export async function conformanceImage(options: HeavenModuleOptions = {}, { signal }: { signal?: AbortSignal } = {}): Promise<string> {
	const { env = process.env } = options;
	return env[HEAVEN_ENV.image] || preparedImage(await createProvider(options), signal, "the box image");
}
