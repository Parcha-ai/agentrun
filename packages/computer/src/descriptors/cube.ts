// Cube Sandbox's descriptor: a sandbox or a desktop on a Cube cluster the operator runs (Tencent's KVM microVMs behind an
// API that speaks E2B's), started from a template the operator registered from the box image. Its keys are the names
// Cube's own SDKs read, so a server set up for Cube already holds them.
import { defineProvider } from "../descriptor.js";
import { LINUX_DESKTOP, SANDBOX } from "./shared.js";

/** The operator's template every Cube computer starts from: a key, and the descriptor's imageEnv. */
const CUBE_TEMPLATE_ENV = "CUBE_TEMPLATE_ID";

export const CUBE = defineProvider({
	id: "cube",
	label: "Cube Sandbox",
	// The cluster is the operator's own, so nothing has a default: the key (whatever its API server checks, CUBE_API_KEY
	// or its auth callback), the API server's URL (its port 3000 by default, not api.<domain>), the domain CubeProxy serves
	// each sandbox's envd under, and the template.
	keys: [
		{ name: "CUBE_API_KEY", option: "apiKey", required: true },
		{ name: "CUBE_API_URL", option: "apiUrl", required: true },
		{ name: "CUBE_SANDBOX_DOMAIN", option: "domain", required: true },
		{ name: CUBE_TEMPLATE_ENV, option: "template", required: true },
	],
	// A cluster the operator runs: no vendor bills by time.
	metered: false,
	unsized: "a Cube sandbox has the size its template was registered with, and its create takes no other",
	// None yet: the box image has Archil's client, but no live run has shown a Cube microVM opens /dev/fuse.
	mounts: [],
	// As E2B's: its programs run in a network of their own, and the sandbox reaches out only for open or a list, through
	// init's egress proxy (hosted/network.ts).
	network: ["none", "open", "allow"],
	// Each configuration names the kind its create() options build: the provider's default is linux.
	capabilities: [
		{ ...SANDBOX, isolation: "microvm", options: { kind: "linux" } },
		{ ...LINUX_DESKTOP, isolation: "microvm", options: { kind: "desktop" } },
	],
	// No default image: every computer starts from the template prepareImage() answers, CUBE_TEMPLATE_ID's.
	prepareImage: true,
	// A port through CubeProxy, the sandbox made with its public traffic off, so the proxy takes only requests with the
	// sandbox's traffic token (e2b.ts port; Cube's restrict-public-access guide).
	ports: "provider_token",
	imageEnv: CUBE_TEMPLATE_ENV,
	images: { names: "a Cube template's id", builds: false },
	load: () => import("../cube.js"),
});
