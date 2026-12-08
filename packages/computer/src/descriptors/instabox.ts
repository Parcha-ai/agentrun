// InstaBox's descriptor: a Linux sandbox on an InstaBox machine (a Firecracker microVM), started from one of InstaBox's
// templates, the minimal one by default, or a snapshot of the key's workspace. One key, the workspace's API key, under the
// name InstaBox's own CLI and SDK read. No desktop and no Archil mount: both need our box image, and a machine takes
// InstaBox's templates alone.
import { defineProvider } from "../descriptor.js";
import { SANDBOX } from "./shared.js";

/** InstaBox's smallest template (unverified until the live run: on every paid plan). */
export const INSTABOX_IMAGE = "minimal";

export const INSTABOX = defineProvider({
	id: "instabox",
	label: "InstaBox",
	keys: [{ name: "INSTABOX_API_KEY", option: "apiKey", required: true }],
	metered: true,
	// Its machine sizes, which its create sends as vcpus and memMiB (instabox.ts create). Source: instabox.sh/llms-full.txt
	// (size catalog 12-07); availability is the plan's.
	sizes: {
		sandbox: {
			types: [
				{ name: "cpu-2x4", cpus: 2, memoryGb: 4 },
				{ name: "cpu-4x8", cpus: 4, memoryGb: 8 },
				{ name: "cpu-8x16", cpus: 8, memoryGb: 16 },
				{ name: "cpu-16x32", cpus: 16, memoryGb: 32 },
				{ name: "cpu-32x64", cpus: 32, memoryGb: 64 },
			],
		},
	},
	// Its create answers the size the vendor runs the computer at (resources), which its time is priced by.
	sized: true,
	mounts: [],
	// All three are init's, through root in the microVM (the machine user's passwordless sudo).
	network: ["none", "open", "allow"],
	capabilities: [{ ...SANDBOX, isolation: "microvm" }],
	defaultImage: { sandbox: INSTABOX_IMAGE },
	load: () => import("../instabox.js"),
});
