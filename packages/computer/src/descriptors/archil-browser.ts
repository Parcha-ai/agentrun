// The Archil browser's descriptor: a Chromium in an Archil sandbox of its own, which reaches a list of hosts and nothing
// else. The account and the region are the archil provider's own (./archil.ts), so a server that is set up for one is for
// the other.
import { defineProvider } from "../descriptor.js";

export const ARCHIL_BROWSER = defineProvider({
	id: "archil-browser",
	label: "Archil browser",
	keys: [{ name: "ARCHIL_API_KEY", option: "apiKey", required: true }],
	settings: [{ name: "archilRegion", option: "region", required: true }],
	metered: true,
	// One vCPU and 2 GiB, the size of every one of them, at Archil's rates ($0.055 a vCPU-hour, $0.020 a GiB-hour).
	usdPerHour: 0.095,
	mounts: [],
	// A list, always: Archil's rule and the browser's own proxy hold the same one, and neither is ever open.
	network: ["allow"],
	capabilities: [{ kind: "browser", groups: ["cdp"], isolation: "microvm" }],
	unserved: { browser: "it reaches the hosts of a list alone, and no setting gives it one" },
	load: () => import("../archil-browser.js"),
});
