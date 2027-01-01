// Archil's descriptor: a sandbox on Archil's persistent sandboxes (microVMs), the run's folder the shared Archil mount
// (mount kind archil): the image's root helper mounts it with the run's own minted token, never Archil's native mount. Every computer starts
// from our box image, the public tag its prepareImage() answers (box-image.ts boxImageRef), or, where the agent's setting
// names image "dev", from the dev box image built FROM it (boxDevImageRef: compilers, Go, bun, uv, pnpm, PostgreSQL and
// Valkey, box/dev/Dockerfile).
import { defineProvider } from "../descriptor.js";
import { SANDBOX } from "./shared.js";

export const ARCHIL = defineProvider({
	id: "archil",
	label: "Archil",
	// The account's API key, the one serve's Archil folders take (Archil's keys are per region).
	keys: [{ name: "ARCHIL_API_KEY", option: "apiKey", required: true }],
	// The region its sandboxes and disks are in (aws-us-east-1): required, with no default, since a key is for one region
	// and a disk mounts only in its own. A server that names none has the provider not set up.
	settings: [{ name: "archilRegion", option: "region", required: true }],
	// What the provider says that is no failure.
	notes: { option: "onNote" },
	metered: true,
	// Each sandbox sized as asked, its create's vcpuCount and memSizeMiB (archil.ts create): 1 to 32 whole vCPUs, 256 to
	// 65536 MiB. Source: pypi.org/project/archil/0.22.0 (size catalog 12-07); an account's limits can be narrower.
	sizes: { sandbox: { range: { cpus: { least: 1, most: 32, whole: true }, memoryGb: { least: 0.25, most: 64 } } } },
	// Its create answers the vCPUs and memory Archil runs the sandbox at, which its time is priced by.
	sized: true,
	mounts: ["archil"],
	sharedMount: true,
	// None: its programs run in a network of their own, their loopback alone (isolation.ts); a sandbox with no Archil
	// mount is made with Archil's egress deny as a second layer. Open and a list: Archil's default egress, and its programs' one way out is
	// init's egress proxy, which reaches the public internet alone, and with a list its hosts alone (hosted/network.ts).
	network: ["none", "open", "allow"],
	// The box image's sandbox, which a setting that names no image gets; and the dev box image's, which `image: "dev"`
	// selects: the same sandbox made with the create() option box "dev", so its prepareImage() answers the dev image. The
	// name is box-image.ts BOX_DEV_IMAGE, written out: a descriptor is data, and box-image.ts reads files.
	capabilities: [
		{ ...SANDBOX, isolation: "microvm", persistence: { keepsState: true, resume: true } },
		{ ...SANDBOX, isolation: "microvm", persistence: { keepsState: true, resume: true }, image: "dev", options: { box: "dev" } },
	],
	// A sandbox's labels are fixed at create. The server keeps the claim that holds it now.
	ledger: { option: "ledger" },
	// No default image: every computer starts from the box image its prepareImage() answers (the dev one for box "dev").
	prepareImage: true,
	load: () => import("../archil.js"),
});
