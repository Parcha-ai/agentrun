// Vercel Sandbox's descriptor: a Linux sandbox on a Vercel Sandbox (a Firecracker microVM), started from our box image
// as the project's registry holds it, the tag its prepareImage() answers (agentrun-box:<recipe hash>). Three keys: the
// access token, a secret, and the team and project ids, which aren't secrets but have no default, so Settings asks for
// them. No Archil mount yet: whether its client mounts in the microVM is unverified until a live run.
import { defineProvider } from "../descriptor.js";
import { SANDBOX } from "./shared.js";

const DEFAULT_PLAN = { name: "cpu-2x4", cpus: 2, memoryGb: 4 };

export const VERCEL = defineProvider({
	id: "vercel",
	label: "Vercel Sandbox",
	keys: [
		{ name: "VERCEL_TOKEN", option: "token", required: true },
		{ name: "VERCEL_TEAM_ID", option: "teamId", required: true },
		{ name: "VERCEL_PROJECT_ID", option: "projectId", required: true },
	],
	metered: true,
	// Its sandbox sizes, 1 or an even 2 to 8 vCPUs with 2048 MiB each, which its create sends as vcpus (vercel.ts create;
	// check refuses any other memory). Source: vercel.com/docs/sandbox/pricing (size catalog 12-07).
	sizes: {
		sandbox: {
			default: DEFAULT_PLAN,
			types: [
				{ name: "cpu-1x2", cpus: 1, memoryGb: 2 },
				DEFAULT_PLAN,
				{ name: "cpu-4x8", cpus: 4, memoryGb: 8 },
				{ name: "cpu-6x12", cpus: 6, memoryGb: 12 },
				{ name: "cpu-8x16", cpus: 8, memoryGb: 16 },
			],
		},
	},
	mounts: [],
	// All three are ours: root in the microVM makes a network namespace (unverified until the live run), so init's fence
	// holds none and its egress proxy open and a list (hosted/network.ts).
	network: ["none", "open", "allow"],
	capabilities: [{ ...SANDBOX, isolation: "microvm" }],
	// No default image: every computer starts from the box image its prepareImage() answers, unless its spec names one.
	prepareImage: true,
	load: () => import("../vercel.js"),
});
