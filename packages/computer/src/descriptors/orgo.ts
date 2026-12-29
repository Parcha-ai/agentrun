// Orgo's descriptor: desktops on Orgo's cloud. The Linux desktop runs computerd (orgo.ts) and is the one offered. The
// Windows and macOS desktops, answered over Orgo's API with no daemon inside (orgo-desktop.ts, create()'s os option),
// are parked: built for the conformance suite, never selected by an agent's setting.
import type { KindCapabilities } from "../kinds.js";
import type { Group } from "../protocol.js";
import { defineProvider, type ParkedConfiguration } from "../descriptor.js";
import { LINUX_DESKTOP } from "./shared.js";

/** Orgo's Linux image: a desktop computer when its setting names none. */
export const ORGO_BASE_IMAGE = "linux";
/** The image a spec names for an Orgo Windows desktop (Windows Server 2019, Orgo's own). */
export const ORGO_WINDOWS_IMAGE = "windows";
/** The image a spec names for an Orgo macOS desktop. */
export const ORGO_MACOS_IMAGE = "macos";
/** What a Windows desktop offers: PowerShell for exec and files, and the screen, the pointer and the keys. */
export const WINDOWS_GROUPS: readonly Group[] = ["exec", "files", "screen", "input.pointer", "input.keys"];
/** What a macOS desktop offers: the shell for exec, and the screen, the pointer and the keys. */
export const MACOS_GROUPS: readonly Group[] = ["exec", "screen", "input.pointer", "input.keys"];

/**
 * Orgo's offered configuration, naming the image an agent's setting selects it by and the create() options that build
 * it (KindCapabilities; serve passes the options to providerFor beside the keys'): the Linux desktop with computerd.
 *
 * Windows and macOS are parked (ORGO_PARKED): create({ os }) still builds them, for the conformance suite and their
 * tests, but no agent's setting selects one, and a setting that names one is refused in words saying so.
 */
export const ORGO_CONFIGURATIONS = [
	// Orgo's suspend keeps a Linux desktop's memory and disk: an agent's own computer resumes where it was.
	{ ...LINUX_DESKTOP, isolation: "vm", image: ORGO_BASE_IMAGE, options: {}, persistence: { keepsState: true, resume: true } },
] as const satisfies readonly KindCapabilities[];

/** Orgo's desktops not offered yet, each as its module builds it (create()'s os), and why, in the words a setting naming
 *  one is refused in. */
export const ORGO_PARKED = [
	{ kind: "desktop", groups: [...WINDOWS_GROUPS], isolation: "vm", image: ORGO_WINDOWS_IMAGE, options: { os: "windows" }, why: "Orgo's Windows desktops are parked for now: Orgo offers Linux desktops" },
	{ kind: "desktop", groups: [...MACOS_GROUPS], isolation: "vm", image: ORGO_MACOS_IMAGE, options: { os: "macos" }, why: "Orgo's macOS desktops are parked for now: Orgo offers Linux desktops" },
] as const satisfies readonly ParkedConfiguration[];

export const ORGO = defineProvider({
	id: "orgo",
	availability: "quota",
	label: "Orgo",
	// The workspace this server's computers live in: every Orgo provider lists only it. Unsaved, it is the key's account's
	// one workspace; with several, a person picks one by name in Settings (orgo-workspaces.ts).
	keys: [
		{ name: "ORGO_API_KEY", option: "apiKey", required: true },
		{ name: "ORGO_WORKSPACE_ID", option: "workspaceId", required: false, picked: true },
	],
	metered: true,
	// The Linux desktop's sizes, its create's cpu and ram (orgo.ts create; check takes 0.5, 1, 2, 4 or 6 CPUs and 4, 8, 16
	// or 32 GB). Source: docs.orgo.ai (size catalog 12-07, which cites orgo-desktop.ts: the parked desktops' adapter).
	sizes: {
		desktop: {
			types: [
				{ name: "small", cpus: 0.5, memoryGb: 4 },
				{ name: "cpu-1x4", cpus: 1, memoryGb: 4 },
				{ name: "medium", cpus: 2, memoryGb: 8, diskGb: 40 },
				{ name: "large", cpus: 4, memoryGb: 16 },
				{ name: "xl", cpus: 6, memoryGb: 32 },
			],
		},
	},
	// Its create answers the size the vendor runs the computer at (resources), which its time is priced by.
	sized: true,
	// None yet: an Archil mount needs an Orgo template that bakes the helper, and a synced folder a /workspace its create
	// makes, which the shared hosted adapter's does and Orgo's own does not.
	mounts: [],
	unmounted: { sync: "Orgo's provider makes no /workspace for a synced folder yet" },
	// The Linux desktop's: none (computerd holds its programs to loopback). Not open or a list: Orgo's own adapter starts
	// no egress proxy, the one way out of that loopback the shared hosted adapter has (hosted/network.ts).
	network: ["none"],
	capabilities: ORGO_CONFIGURATIONS,
	parked: ORGO_PARKED,
	// An agent's own computers' labels: Orgo holds none, and a detached computer is never woken to read its labels file.
	ledger: { option: "ledger" },
	defaultImage: { desktop: ORGO_BASE_IMAGE },
	load: () => import("../orgo.js"),
});
