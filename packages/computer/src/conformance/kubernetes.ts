import { createHash } from "node:crypto";
import { create, createVersionDrift } from "../kubernetes.js";
import { KubernetesHost, type KubernetesOptions } from "../kubernetes-host.js";
import { requireLive, type Env } from "./module-kit.js";

export const ENV = {
	live: "AGENTRUN_COMPUTER_LIVE_KUBERNETES",
	pool: "COMPUTER_KUBERNETES_POOL",
	server: "COMPUTER_KUBERNETES_SERVER",
	namespace: "COMPUTER_KUBERNETES_NAMESPACE",
	owner: "COMPUTER_KUBERNETES_OWNER",
	image: "COMPUTER_KUBERNETES_IMAGE",
	selector: "COMPUTER_KUBERNETES_NETWORK_SELECTOR",
	labels: "COMPUTER_KUBERNETES_LABELS",
};
export function settingsFromEnv(env: Env = process.env): KubernetesOptions {
	const pool = env[ENV.pool] ?? "";
	return {
		pool,
		env: {
			AGENTRUN_KUBERNETES_ALLOWED_POOL: pool,
			AGENTRUN_KUBERNETES_SERVER: env[ENV.server],
			AGENTRUN_KUBERNETES_NAMESPACE: env[ENV.namespace],
			AGENTRUN_KUBERNETES_OWNER: env[ENV.owner],
			AGENTRUN_KUBERNETES_IMAGE: env[ENV.image],
			AGENTRUN_KUBERNETES_NETWORK_SELECTOR: env[ENV.selector],
			AGENTRUN_KUBERNETES_LABELS: env[ENV.labels],
		},
	};
}
type Options = { env?: Env };
function liveSettings({ env = process.env }: Options = {}) {
	requireLive(env, ENV.live, "Kubernetes conformance creates real computers");
	return settingsFromEnv(env);
}
export const createProvider = (options?: Options) => create(liveSettings(options));
export const createDriftedProvider = (options?: Options) => createVersionDrift(liveSettings(options));
export const createHost = (options?: Options) => new KubernetesHost(liveSettings(options));
export const conformanceImage = () => "default";
export function sweepScope({ env = process.env }: Options = {}): string {
	const labels = Object.entries(JSON.parse(env[ENV.labels] || "{}")).sort();
	const scope = [env[ENV.server], env[ENV.namespace], env[ENV.owner], env[ENV.pool], labels];
	return createHash("sha256").update(JSON.stringify(scope)).digest("hex");
}
