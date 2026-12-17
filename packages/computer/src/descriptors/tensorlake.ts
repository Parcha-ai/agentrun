// Tensorlake's descriptor: a Linux sandbox on a Tensorlake sandbox (a microVM), started from one of Tensorlake's images,
// tensorlake/ubuntu-minimal by default, or one registered in the key's project. One key, the project's API key, under the
// name Tensorlake's own CLI and SDK read. No desktop and no Archil mount: both need our box image, and a sandbox boots
// a registered image alone.
import { defineProvider } from "../descriptor.js";
import { SANDBOX } from "./shared.js";

/** Tensorlake's default sandbox image (https://docs.tensorlake.ai/sandboxes/tensorlake-images.md). */
export const TENSORLAKE_IMAGE = "tensorlake/ubuntu-minimal";

// At least 1 GiB total and at most 8 per vCPU make 1/8 vCPU the smallest possible allocation.
export const TENSORLAKE_RANGE = {
	cpus: { least: 1 / 8, most: 16 },
	// Create takes whole MB. Fractional CPUs are allowed, so each additional MB needs 1/8192 vCPU.
	memoryGb: { least: 1, most: 128, step: 1 / 1024 },
	minMemoryGbPerCpu: 1,
	memoryGbPerCpu: 8,
} as const;

export const TENSORLAKE = defineProvider({
	id: "tensorlake",
	label: "Tensorlake",
	keys: [{ name: "TENSORLAKE_API_KEY", option: "apiKey", required: true }],
	metered: true,
	// Its create answers the size the vendor runs the computer at (resources), which its time is priced by: every read
	// of a sandbox carries its cpus, memory_mb and disk_mb (O SandboxInfo.resources, required).
	sized: true,
	sizes: { sandbox: { range: TENSORLAKE_RANGE } },
	mounts: [],
	// All three are init's, through root in the microVM (tl-user's passwordless sudo).
	network: ["none", "open", "allow"],
	capabilities: [{ ...SANDBOX, isolation: "microvm" }],
	defaultImage: { sandbox: TENSORLAKE_IMAGE },
	load: () => import("../tensorlake.js"),
});
