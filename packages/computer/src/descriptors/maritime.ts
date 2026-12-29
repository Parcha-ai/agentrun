// Maritime's descriptor: a Linux sandbox on a Maritime virtual machine (a micro-VM with its own kernel), started from
// the box snapshot, which prepareImage() builds once in the key's account on Maritime's `base` (its create refuses an
// OCI reference). Its machines dial the server (MachineHost facts.connect "dial"): Maritime's own commands take stdin as
// one string given at the start, which can't carry the stdio bridge, so a background command starts agentrun-dial as
// root (sudo -n its launcher, the one command the box snapshot grants the data plane's user) and computerd dials the
// server's attach route.
// One key, under the name Maritime's own SDK reads (maritime-sdk dist/index.js: process.env.MARITIME_API_KEY).
import { defineProvider } from "../descriptor.js";
import { SANDBOX } from "./shared.js";

export const MARITIME = defineProvider({
	id: "maritime",
	availability: "quota",
	label: "Maritime",
	keys: [{ name: "MARITIME_API_KEY", option: "apiKey", required: true }],
	metered: true,
	// Each VM sized as asked, its create's vcpu and memoryMib (maritime.ts create): 1 to 16 whole vCPUs, 1 to 64 whole
	// GiB. Source: maritime.sh/docs/ephemeral-sandboxes (size catalog 12-07; its preset names label vendor shapes the
	// adapter never sends).
	sizes: { sandbox: { range: { cpus: { least: 1, most: 16, whole: true }, memoryGb: { least: 1, most: 64, whole: true } } } },
	// Its create answers the size the vendor runs the VM at (resources: S SandboxData's vcpu and memoryMib), which its
	// time is priced by.
	sized: true,
	// Its machines dial the server: Maritime's commands take no live stdin, so nothing reaches into one.
	connect: "dial",
	// None: a machine that dials takes no Archil mount (mountsOf).
	mounts: [],
	// All three are init's, in its own network inside the VM (root makes a network namespace there: `sudo -n unshare -n
	// true` succeeds on `base`). The VM itself always reaches out (egress all): it fetches its daemon from the server and
	// dials it.
	network: ["none", "open", "allow"],
	// A linux computer alone: no desktop until the live run.
	capabilities: [{ ...SANDBOX, isolation: "microvm" }],
	// No default image: Maritime's templates have no agentrun-dial, so every computer starts from the box snapshot its
	// prepareImage() answers (agentrun-box-<recipe hash>-<build hash>, found in the account's snapshots or built there).
	prepareImage: true,
	load: () => import("../maritime.js"),
});
