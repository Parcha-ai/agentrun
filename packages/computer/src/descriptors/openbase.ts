// OpenBase's descriptor: a self-hosted Chromium per session over CDP, with its live view, on the operator's own
// Docker or Kubernetes, behind the Browserbase v1 API.
import { defineProvider } from "../descriptor.js";
import { BROWSER_IMAGE } from "./shared.js";

export const OPENBASE = defineProvider({
	id: "openbase",
	label: "OpenBase",
	keys: [
		{ name: "OPENBASE_API_KEY", option: "apiKey", required: true },
		// The operator's own server: there is no default, as OpenBase runs where its operator runs it.
		{ name: "OPENBASE_BASE_URL", option: "apiUrl", required: true },
	],
	// The operator's own machines: no vendor bills its sessions by time.
	metered: false,
	mounts: [],
	// The session's own network, open: the provider cannot close or narrow it.
	network: ["open"],
	capabilities: [{ kind: "browser", groups: ["cdp", "stream"] }],
	defaultImage: { browser: BROWSER_IMAGE },
	// A profile is a context, which OpenBase writes back as a saving session ends, sealed at rest, and holds under a writer
	// lock until then. Live, a release answered in milliseconds and a session opened on the context at once; 5 s covers a
	// saving session that ends on its own timeout, with no release to wait on.
	profiles: { settleMs: 5_000 },
	load: () => import("../openbase.js"),
});
