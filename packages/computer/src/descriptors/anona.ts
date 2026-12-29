// Anona Compute's descriptor: a Linux sandbox on an Anona Compute microVM, through E2B's API (the e2b SDK against Anona's
// domain, anona.ts). One key, from the dashboard. No desktop and no Archil mount: neither is checked on its templates, so
// the descriptor declares neither. Every sandbox starts from one of Anona's templates, `base` by default.
import { defineProvider } from "../descriptor.js";
import { SANDBOX } from "./shared.js";

/** The template a computer starts from when none is named: Anona's plain Linux one. */
export const ANONA_TEMPLATE = "base";

export const ANONA = defineProvider({
	id: "anona",
	label: "Anona Compute",
	keys: [{ name: "ANONA_API_KEY", option: "apiKey", required: true }],
	metered: true,
	// Its create passes the template alone (e2b.ts create), whose build fixes the size.
	unsized: "an Anona Compute sandbox has the size its template was built with, and its create takes no other",
	// Its create answers the size the vendor runs the computer at (resources), which its time is priced by.
	sized: true,
	mounts: [],
	// All three are init's, as on E2B: the sandbox is made with no internet access, or with it and init's egress proxy.
	network: ["none", "open", "allow"],
	capabilities: [{ ...SANDBOX, isolation: "microvm" }],
	// No default image: a computer starts from the template its prepareImage() answers, `base` or the one options.template names.
	prepareImage: true,
	// A port through the sandbox's host, its public traffic off at create, so the edge takes only requests with the
	// sandbox's traffic token (e2b.ts port).
	ports: "provider_token",
	// A sandbox starts from a template its caller names; none is built from a spec.
	images: { names: "an Anona Compute template's name", builds: false },
	load: () => import("../anona.js"),
});
