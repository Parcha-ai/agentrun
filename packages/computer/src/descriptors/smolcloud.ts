// smol cloud's descriptor: a Linux sandbox on a smol cloud machine (a microVM booted from an OCI image), started from
// our box image, the public registry tag its prepareImage() answers (box-image.ts), which smol cloud pulls at create. No
// mount yet: smol cloud binds the machine's own storage disk at /workspace, and the adapter holds a synced folder only
// where nothing is mounted there, so the run's folder can't be a synced folder on smol cloud.
import { defineProvider } from "../descriptor.js";
import { SANDBOX } from "./shared.js";

export const SMOLCLOUD = defineProvider({
	id: "smolcloud",
	label: "smol cloud",
	keys: [{ name: "SMOLCLOUD_API_KEY", option: "apiKey", required: true }],
	metered: true,
	// Each machine sized as asked, its create's resources.cpus and memoryMb (smolcloud.ts create): 1 to 32 whole vCPUs,
	// 256 MiB to 32 GiB, the top self-serve plan's bounds; a lower plan's account has lower ceilings. Source:
	// www.smolmachines.com/docs/cloud/api-reference (size catalog 12-07).
	sizes: { sandbox: { range: { cpus: { least: 1, most: 32, whole: true }, memoryGb: { least: 0.25, most: 32 } } } },
	mounts: [],
	unmounted: { sync: "smol cloud binds each machine's own storage disk at /workspace, and a synced folder can be held only where nothing is mounted there" },
	// All three are ours: root in the guest makes a network namespace, so init's fence holds none and its egress proxy
	// open and a list (hosted/network.ts).
	network: ["none", "open", "allow"],
	capabilities: [{ ...SANDBOX, isolation: "microvm" }],
	// No default image: every computer starts from the box image its prepareImage() answers, unless its spec names one.
	prepareImage: true,
	load: () => import("../smolcloud.js"),
});
