// E2B's descriptor: a sandbox or a desktop, the run's folder on an Archil disk. Both start from our box template, the
// public E2B template its prepareImage() answers (box-image.ts boxE2bTemplate), which has Archil's client and a desktop,
// unless the operator names another (AGENTRUN_E2B_TEMPLATE).
import { defineProvider } from "../descriptor.js";
import { LINUX_DESKTOP, SANDBOX } from "./shared.js";

/** The operator's template for every E2B computer, in place of the box template: a key, and the descriptor's imageEnv. */
const E2B_TEMPLATE_ENV = "AGENTRUN_E2B_TEMPLATE";

export const E2B = defineProvider({
	id: "e2b",
	label: "E2B",
	// The key, then three operator settings, none a secret: the domain of a cloud that speaks E2B's API (its API is
	// https://api.<domain> unless AGENTRUN_E2B_API_URL names another), and the template every computer starts from. The key
	// is whichever cloud's the domain names.
	keys: [
		{ name: "E2B_API_KEY", option: "apiKey", required: true },
		{ name: "AGENTRUN_E2B_DOMAIN", option: "domain", required: false },
		{ name: "AGENTRUN_E2B_API_URL", option: "apiUrl", required: false },
		{ name: E2B_TEMPLATE_ENV, option: "template", required: false },
	],
	// How the server reaches its machines: exec (the provider's default, when the server's settings name none), a bridge
	// through envd per connection, or dial, the machine dials the server (a sandbox or a desktop, as on exec).
	settings: [{ name: "e2bConnect", option: "connect" }],
	connect: "either",
	metered: true,
	// Its create passes the template alone (e2b.ts create), whose build fixes the size: box/build-e2b.mjs's is 2 vCPUs and
	// 4096 MiB. No size is selected per computer (size catalog 12-07: not honored by the adapter).
	unsized: "an E2B sandbox has the size its template was built with, and its create takes no other",
	// Its create answers the size the vendor runs the computer at (resources), which its time is priced by.
	sized: true,
	sharedMount: false,
	mounts: ["archil"],
	// None: its programs run in a network of their own, their loopback alone (isolation.ts), and the sandbox is made with
	// no internet access. Open and a list: the sandbox gets internet access, and its programs' one way out is init's egress
	// proxy, which reaches the public internet alone, and with a list its hosts alone (hosted/network.ts).
	network: ["none", "open", "allow"],
	capabilities: [
		{ ...SANDBOX, isolation: "microvm" },
		{ ...LINUX_DESKTOP, isolation: "microvm" },
	],
	// No default image: every computer, sandbox or desktop, starts from the template its prepareImage() answers, the box
	// one or the operator's.
	prepareImage: true,
	// A port through the sandbox's E2B host, its public traffic off at create, so E2B's edge takes only requests with the
	// sandbox's traffic token (e2b.ts port).
	ports: "provider_token",
	// The operator's template, as Daytona's AGENTRUN_DAYTONA_SNAPSHOT: serve reads it as the image of every E2B computer,
	// and takes a computer.image that names it. A Mode 2 folder mounts Archil in it, so it needs box/Dockerfile's client.
	imageEnv: E2B_TEMPLATE_ENV,
	// A sandbox starts from a template its caller names, or one E2B builds from a spec (e2b.ts buildImage: a template
	// named by the spec's digest, FROM the ref with the env and each step), found by that name once built.
	images: { names: "an E2B template's name (team/name for another team's public one)", builds: true },
	load: () => import("../e2b.js"),
});
