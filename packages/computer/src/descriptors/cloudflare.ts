// Cloudflare's descriptor: a Linux sandbox in a Cloudflare Container (a Firecracker microVM) in the operator's own
// account, started by the relay Worker the operator deploys from packages/computer/relays/cloudflare, from the box image
// that relay was built FROM. Its containers dial the server (MachineHost facts.connect "dial"): Cloudflare has no REST
// call that starts or reaches into a container, so the relay creates, lists and deletes them, and computerd dials the
// server's attach route.
import { defineProvider } from "../descriptor.js";
import { LINUX_DESKTOP, SANDBOX } from "./shared.js";

/** The relay's routes and rows this package speaks: the relay template's RELAY_VERSION; testConnection refuses another. */
export const CLOUDFLARE_RELAY_VERSION = 1;

const DEFAULT_PLAN = { name: "standard-3", cpus: 2, memoryGb: 8, diskGb: 16 };

const CLOUDFLARE_SIZES = {
	default: DEFAULT_PLAN,
	types: [
		{ name: "standard-1", cpus: 0.5, memoryGb: 4, diskGb: 8 },
		{ name: "standard-2", cpus: 1, memoryGb: 6, diskGb: 12 },
		DEFAULT_PLAN,
		{ name: "standard-4", cpus: 4, memoryGb: 12, diskGb: 20 },
	],
};

export const CLOUDFLARE = defineProvider({
	id: "cloudflare",
	label: "Cloudflare",
	keys: [
		{ name: "CLOUDFLARE_RELAY_URL", option: "relayUrl", required: true },
		{ name: "CLOUDFLARE_RELAY_TOKEN", option: "relayToken", required: true },
	],
	metered: true,
	// Its standard instance types, the smallest of which that holds the CPUs and memory asked its create sends the relay
	// (cloudflare.ts create: instanceOf), a sandbox's and a desktop's alike. Source:
	// developers.cloudflare.com/containers/platform/limits (size catalog 12-07).
	sizes: { sandbox: CLOUDFLARE_SIZES, desktop: CLOUDFLARE_SIZES },
	// Its containers dial the server: Cloudflare has no REST call that reaches into one.
	connect: "dial",
	// None: a machine that dials takes no Archil mount (mountsOf).
	mounts: [],
	// None: its programs run in init's network of their own, their loopback alone (isolation.ts). Open and a list: their
	// one way out is init's egress proxy (hosted/network.ts). The container itself always reaches out (enableInternet): it
	// fetches its daemon from the server and dials it.
	network: ["none", "open", "allow"],
	// A linux computer, or a desktop: the box image's X server and xfwm4, started through computerd over the socket the
	// container dialed. A desktop's size is the sandbox's, the adapter's default of 2 vCPUs and 4 GiB, which takes
	// standard-3 (2 vCPUs, 8 GiB, 16 GB of disk; cloudflare.ts).
	capabilities: [
		{ ...SANDBOX, isolation: "microvm" },
		{ ...LINUX_DESKTOP, isolation: "microvm", options: { kind: "desktop" } },
	],
	// No default image: every computer starts from the box image the relay was deployed with, which prepareImage() reads.
	prepareImage: true,
	load: () => import("../cloudflare.js"),
});
