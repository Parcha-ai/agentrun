// Agent37's descriptor: a Linux sandbox or a Linux desktop on an Agent37 instance (a VM by default), the run's folder on
// an Archil disk. Both start from our box image, which its prepareImage() registers in the key's own workspace from the
// public image the release publishes (box-image.ts).
import { defineProvider } from "../descriptor.js";
import { LINUX_DESKTOP, SANDBOX } from "./shared.js";

/** Agent37's plain Linux template, a spec's image for a caller of the provider that names its own. */
export const AGENT37_BASE_TEMPLATE = "agent37-base";

const AGENT37_SIZES = {
	types: [
		{ name: "cpu-2x4", cpus: 2, memoryGb: 4 },
		{ name: "cpu-4x8", cpus: 4, memoryGb: 8 },
		{ name: "cpu-4x16", cpus: 4, memoryGb: 16 },
		{ name: "cpu-4x32", cpus: 4, memoryGb: 32 },
	],
};

export const AGENT37 = defineProvider({
	id: "agent37",
	label: "Agent37",
	keys: [
		{ name: "AGENT37_API_KEY", option: "apiKey", required: true },
		// Every command reaches the machine over SSH. Optional: the private half of a key already on the workspace, used as
		// given; unset, the provider makes its own and registers it with the API key (agent37.ts, kept in `secrets`).
		{ name: "AGENT37_SSH_KEY", option: "sshKey", required: false },
	],
	// The SSH key the provider makes for itself, kept in the server's sealed store: one per server.
	secrets: { option: "secrets" },
	metered: true,
	// Its documented CPU/RAM shapes, which its create sends as resources (agent37.ts create: shapeOf), a sandbox's and a
	// desktop's alike; an untyped create inherits its template's. Source: www.agent37.com/benchmarks (size catalog 12-07).
	sizes: { sandbox: AGENT37_SIZES, desktop: AGENT37_SIZES },
	// Its create answers the size the vendor runs the computer at (resources), which its time is priced by.
	sized: true,
	mounts: ["archil"],
	// None: its programs run in a network of their own, their loopback alone (isolation.ts), and the instance is made
	// deny-all. Open and a list: the instance is made allow-all, and its programs' one way out is init's egress proxy,
	// which reaches the public internet alone, and with a list its hosts alone (hosted/network.ts).
	network: ["none", "open", "allow"],
	// Each configuration built by its own create() options: kind linux is the provider's default. Its instance type is the
	// provider's default, vm, which the registry never changes.
	capabilities: [
		{ ...SANDBOX, isolation: "vm" },
		{ ...LINUX_DESKTOP, isolation: "vm", options: { kind: "desktop" } },
	],
	// No default image: every computer starts from the box template its prepareImage() registers (agentrun-box-<hash>).
	prepareImage: true,
	load: () => import("../agent37.js"),
});
