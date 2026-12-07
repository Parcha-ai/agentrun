// SandboxPlease's descriptor: a Linux sandbox through SandboxPlease, a router that starts it on a provider it picks or the
// operator pins (AGENTRUN_SANDBOXPLEASE_SANDBOX), from SandboxPlease's base template, the same Ubuntu on every provider.
// No desktop and no Archil mount: both need our box image, which not every provider SandboxPlease routes to can start.
// The run's folder is a synced folder (derived).
import { defineProvider } from "../descriptor.js";
import { SANDBOX } from "./shared.js";

/** SandboxPlease's base template, the image every computer starts from unless its spec names another. */
export const SANDBOXPLEASE_IMAGE = "sandboxplease/base";

export const SANDBOXPLEASE = defineProvider({
	id: "sandboxplease",
	label: "SandboxPlease",
	// The key, then where each sandbox runs: "auto", a provider id ("e2b") or a provider and size ("e2b/standard").
	keys: [
		{ name: "SANDBOXPLEASE_API_KEY", option: "apiKey", required: true },
		{ name: "AGENTRUN_SANDBOXPLEASE_SANDBOX", option: "sandbox", required: false },
	],
	metered: true,
	// Its create answers the size the provider runs the computer at (resources), which its time is priced by.
	sized: true,
	mounts: [],
	// All three are init's, through root in the sandbox (the command user's passwordless sudo where it is not root).
	network: ["none", "open", "allow"],
	// The weakest the router may pick: a microVM on most providers, gVisor or a container on some.
	capabilities: [{ ...SANDBOX, isolation: "container" }],
	defaultImage: { sandbox: SANDBOXPLEASE_IMAGE },
	load: () => import("../sandboxplease.js"),
});
