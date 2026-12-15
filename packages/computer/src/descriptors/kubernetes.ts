import { defineProvider } from "../descriptor.js";
import { SANDBOX } from "./shared.js";

// Cluster selection belongs to the operator. A caller can never supply a kubeconfig or API endpoint.
export const KUBERNETES = defineProvider({
	id: "kubernetes",
	label: "Kubernetes",
	keys: [{ name: "AGENTRUN_KUBERNETES_POOL", option: "pool", required: true }],
	hostEnv: [
		"AGENTRUN_KUBERNETES_ALLOWED_POOL",
		"AGENTRUN_KUBERNETES_SERVER",
		"AGENTRUN_KUBERNETES_NAMESPACE",
		"AGENTRUN_KUBERNETES_OWNER",
		"AGENTRUN_KUBERNETES_IMAGE",
		"AGENTRUN_KUBERNETES_NETWORK_SELECTOR",
		"AGENTRUN_KUBERNETES_LABELS",
	],
	hostCommand: { command: "kubectl", from: "the Kubernetes command-line tools" },
	metered: true,
	sized: true,
	sizes: { sandbox: { default: { name: "default", cpus: 2, memoryGb: 4, diskGb: 10 } } },
	mounts: [],
	network: ["none"],
	capabilities: [{ ...SANDBOX, isolation: "gvisor" }],
	defaultImage: { sandbox: "default" },
	load: () => import("../kubernetes.js"),
});
