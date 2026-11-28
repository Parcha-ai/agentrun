// E2B's descriptor: a sandbox or a desktop, the run's folder on an Archil disk. Both start from our box template, the
// public E2B template its prepareImage() answers (box-image.ts boxE2bTemplate), which has Archil's client and a desktop.
import { defineProvider } from "../descriptor.js";
import { LINUX_DESKTOP, SANDBOX } from "./shared.js";

export const E2B = defineProvider({
	id: "e2b",
	label: "E2B",
	keys: [{ name: "E2B_API_KEY", option: "apiKey", required: true }],
	// How the server reaches its machines: exec (the provider's default, when the server's settings name none), a bridge
	// through envd per connection, or dial, the machine dials the server (a sandbox or a desktop, as on exec).
	settings: [{ name: "e2bConnect", option: "connect" }],
	connect: "either",
	metered: true,
	mounts: ["archil"],
	// None: its programs run in a network of their own, their loopback alone (isolation.ts), and the sandbox is made with
	// no internet access. Open and a list: the sandbox gets internet access, and its programs' one way out is init's egress
	// proxy, which reaches the public internet alone, and with a list its hosts alone (hosted/network.ts).
	network: ["none", "open", "allow"],
	// Each configuration names the kind its create() options build: the provider's default is a desktop, so a sandbox
	// without it would start the X display and be checked as one.
	capabilities: [{ ...SANDBOX, options: { kind: "linux" } }, { ...LINUX_DESKTOP, options: { kind: "desktop" } }],
	// No default image: every computer, sandbox or desktop, starts from the box template its prepareImage() answers.
	prepareImage: true,
	// The operator's own template for every E2B computer, named here, in place of the box template: one built from it, with
	// Archil's client and the desktop it has (such as one with an agent CLI baked in, which a Codex session then never
	// fetches). The box template stands while unset.
	imageEnv: "AGENTRUN_E2B_TEMPLATE",
	load: () => import("../e2b.js"),
});
