// Docker's descriptor: computers on this machine's Docker, a sandbox or a desktop; no key, no meter.
import { DOCKER_ENV_NAMES } from "./env-names.js";
import { defineProvider } from "../descriptor.js";
import { LINUX_DESKTOP, SANDBOX } from "./shared.js";

export const DOCKER = defineProvider({
	id: "docker",
	label: "Docker",
	keys: [],
	metered: false,
	// Its create sets a cgroup's CPU quota and memory (docker.ts), but no catalog bounds a host's: past its CPUs or memory a
	// run is refused at start, so no size is offered until the server reads its host's (size catalog 12-07: no range).
	unsized: "a Docker computer has the size this server's operator sets for every one (AGENTRUN_BOX_CPUS, AGENTRUN_BOX_MEMORY)",
	mounts: ["bind"],
	// None, open, or an allowlist through the server's egress proxy.
	network: ["none", "open", "allow"],
	// Each configuration built by its own create() options: the desktop's start the X server (desktop: {}); without them
	// the provider makes a linux computer, with no screen and no apps.
	capabilities: [
		{ ...SANDBOX, isolation: "container" },
		{ ...LINUX_DESKTOP, isolation: "container", options: { desktop: {} } },
	],
	// A sandbox's own image by name, an agent's setting's: one of the operator's list alone (serve's computerSpecOf
	// refuses any other), pulled at create when Docker has none. No build from a spec.
	images: { names: "an image this server's operator lists in AGENTRUN_DOCKER_IMAGES (a registry ref or a local tag), sized as the operator lists it", builds: false },
	// No default image: the server makes one from the provider's recipe (prepareImage) before the first create.
	prepareImage: true,
	local: true,
	// The box a new agent with no place gets, where this machine's Docker answers.
	defaultBox: true,
	// What the docker CLI reads (env-names.ts DOCKER_ENV_NAMES): the server's own values of these, and no other.
	hostEnv: DOCKER_ENV_NAMES,
	load: () => import("../docker.js"),
});
