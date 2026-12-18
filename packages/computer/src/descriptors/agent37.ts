// Agent37's descriptor: a Linux sandbox or a Linux desktop on an Agent37 instance (a VM by default), the run's folder on
// an Archil disk. Both start from our box image, which its prepareImage() registers in the key's own workspace from the
// public image the release publishes (box-image.ts).
import { defineProvider } from "../descriptor.js";
import { LINUX_DESKTOP, SANDBOX } from "./shared.js";

/** Agent37's plain Linux template, a spec's image for a caller of the provider that names its own. */
export const AGENT37_BASE_TEMPLATE = "agent37-base";

// Agent37's published monthly rates (its billing docs, read 2026-12-12): $0.80 a vCPU, $0.70 a GB of memory and
// $0.08 a GB of disk, over a 730-hour month, metered by the minute while an instance runs.
const AGENT37_USD_PER_MONTH = { cpu: 0.8, memoryGb: 0.7, diskGb: 0.08 } as const;
/** A size's list price while it runs, in USD per hour, to the millionth of a dollar. */
const agent37UsdPerHour = (cpus: number, memoryGb: number, diskGb: number): number =>
	Math.round(((cpus * AGENT37_USD_PER_MONTH.cpu + memoryGb * AGENT37_USD_PER_MONTH.memoryGb + diskGb * AGENT37_USD_PER_MONTH.diskGb) / 730) * 1e6) / 1e6;
const agent37Size = <const N extends string>(name: N, cpus: number, memoryGb: number, diskGb: number) =>
	({ name, cpus, memoryGb, diskGb, usdPerHour: agent37UsdPerHour(cpus, memoryGb, diskGb) }) as const;

// Preset disk capacities from Agent37's VM sizing docs. The create sends them explicitly because a template can
// otherwise choose a different disk size.
export const AGENT37_SIZE_TYPES = [
	agent37Size("cpu-2x4", 2, 4, 4),
	agent37Size("cpu-4x8", 4, 8, 6),
	agent37Size("cpu-4x16", 4, 16, 12),
	agent37Size("cpu-4x32", 4, 32, 24),
] as const;

const AGENT37_SIZES = { types: AGENT37_SIZE_TYPES, default: AGENT37_SIZE_TYPES[0] };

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
	billableDisk: true,
	// The same sizes for sandboxes and desktops, including the disk capacity a sized create sends.
	// Source: https://www.agent37.com/docs/agents-api/vm-instances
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
