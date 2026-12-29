// Fly Machines' descriptor: a Linux sandbox on a Fly Machine (a Firecracker microVM) in the operator's Fly app, started
// from our box image, the public registry tag its prepareImage() answers (box-image.ts), which Fly pulls at each create.
// Its machines dial the server (MachineHost facts.connect "dial"): Fly's exec answers only once the command ends, so
// nothing reaches into a machine from outside, and its computerd dials the server's attach route instead.
import { defineProvider } from "../descriptor.js";
import { LINUX_DESKTOP, SANDBOX } from "./shared.js";

const FLY_SIZES = {
	types: [
		{ name: "shared-cpu-1x2", cpus: 1, memoryGb: 2 },
		{ name: "shared-cpu-2x4", cpus: 2, memoryGb: 4 },
		{ name: "shared-cpu-4x8", cpus: 4, memoryGb: 8 },
		{ name: "shared-cpu-6x12", cpus: 6, memoryGb: 12 },
		{ name: "shared-cpu-8x16", cpus: 8, memoryGb: 16 },
	],
};

export const FLY = defineProvider({
	id: "fly",
	availability: "machine",
	label: "Fly Machines",
	keys: [
		{ name: "FLY_API_TOKEN", option: "apiToken", required: true },
		// The Fly app its machines live in: one the operator made (fly apps create), as Fly's app names are global, so there
		// is no default. Saved beside the token in Settings → Computers, as Orgo's workspace and Daytona's URL are.
		{ name: "FLY_APP", option: "app", required: true },
	],
	metered: true,
	// Its shared-CPU guests, as its create sends them (fly.ts create: cpus and memory_mb), a sandbox's and a desktop's
	// alike. Fly takes 1, 2, 4, 6 or 8 shared CPUs with 256 to 2048 MiB each (fly.ts check), so each is a size here at
	// its most memory: the smallest that holds an ask. Source: fly.io/docs/machines/api/machines-resource (size catalog
	// 12-07, which reads it as a range).
	sizes: { sandbox: FLY_SIZES, desktop: FLY_SIZES },
	// Its create answers the size the vendor runs the computer at (resources), which its time is priced by.
	sized: true,
	// Its machines dial the server: Fly's exec answers only once the command ends, so nothing reaches into one.
	connect: "dial",
	// None: a machine that dials takes no Archil mount (mountsOf).
	mounts: [],
	// None: its programs run in init's network of their own, their loopback alone (isolation.ts). Open and a list: their
	// one way out is init's egress proxy, which reaches the public internet alone, and with a list its hosts alone
	// (hosted/network.ts). The machine itself always reaches out: it fetches its daemon from the server and dials it.
	network: ["none", "open", "allow"],
	// A linux computer, or a desktop: the box image's X server and xfwm4, started through computerd over the socket the
	// machine dialed. A desktop's size is the sandbox's, the adapter's default of 2 shared CPUs and 4 GiB (fly.ts).
	capabilities: [
		{ ...SANDBOX, isolation: "microvm" },
		{ ...LINUX_DESKTOP, isolation: "microvm", options: { kind: "desktop" } },
	],
	// No default image: every computer starts from the box image its prepareImage() answers.
	prepareImage: true,
	load: () => import("../fly.js"),
});
