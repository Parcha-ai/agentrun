// The phone harness's descriptor: a cloud Android over adb, its sessions in a ledger the server keeps. The account's own
// cloud iPhone, answered over its session's control API with no driver on the phone (phone-control.ts, create()'s
// platform option), is parked: built for the conformance suite, never selected by an agent's setting.
import { defineProvider, type ParkedConfiguration } from "../descriptor.js";
import type { Group } from "../protocol.js";
import { ADB_ENV_NAMES } from "./env-names.js";

/** The groups a phone harness phone offers: phoned's, the driver it runs (daemon-android/), in its hello's order. */
export const PHONE_GROUPS: readonly Group[] = ["exec", "screen", "input.keys", "input.touch", "apps", "ui"];

/**
 * What a cloud iPhone offers. Its control API has no op that ends an app, so it answers apps.terminate with a refusal in
 * words; input.keys and ui wait for a live run on a real iPhone to show its ops take them.
 */
export const IOS_GROUPS: readonly Group[] = ["screen", "input.touch", "apps"];

/** The phone harness's Android: a phone computer when its setting names no image. */
export const PHONE_IMAGE = "android";

/** The image a spec names for the account's cloud iPhone. */
export const IOS_IMAGE = "ios";

/** The phone harness's phones not offered yet, each as create() builds it (its platform option), and why. */
export const PHONE_PARKED = [
	{
		kind: "ios",
		groups: [...IOS_GROUPS],
		image: IOS_IMAGE,
		options: { platform: "ios" },
		why: "the phone harness's cloud iPhone is parked for now: it is proven on fakes, and no live run on a real iPhone has passed",
	},
] as const satisfies readonly ParkedConfiguration[];

export const PHONE_HARNESS = defineProvider({
	id: "phone-harness",
	label: "Phone harness",
	keys: [{ name: "PHONE_HARNESS_API_KEY", option: "apiKey", required: true }],
	metered: true,
	mounts: [],
	// The vendor's own network, open: it cannot be closed or narrowed.
	network: ["open"],
	capabilities: [{ kind: "android", groups: [...PHONE_GROUPS] }],
	parked: PHONE_PARKED,
	defaultImage: { phone: PHONE_IMAGE },
	// The phones it rents, by session: the server's store backs this ledger, so a phone is never lost across restarts.
	ledger: { option: "ledger" },
	// The phone is driven by adb from the server's machine (the module's adb option, adb on PATH by default). Google
	// builds platform-tools for x86-64 Linux, macOS and x86-64 Windows alone.
	hostCommand: { command: "adb", from: "Android platform-tools", builds: ["linux-x64", "darwin-x64", "darwin-arm64", "win32-x64"] },
	// The APKs every phone installs, files on this machine each pinned by its sha256: the operator's setting alone. And
	// what adb reads (ADB_ENV_NAMES), the only environment an adb the provider runs starts with.
	hostEnv: ["PHONE_HARNESS_APKS", ...ADB_ENV_NAMES],
	load: () => import("../phone-harness.js"),
});
