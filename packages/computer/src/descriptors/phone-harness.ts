// The phone harness's descriptor: a cloud Android over adb, its sessions in a ledger the server keeps.
import { defineProvider } from "../descriptor.js";
import type { Group } from "../protocol.js";
import { ADB_ENV_NAMES } from "./env-names.js";

/** The groups a phone harness phone offers: phoned's, the driver it runs (daemon-android/), in its hello's order. */
export const PHONE_GROUPS: readonly Group[] = ["exec", "screen", "input.keys", "input.touch", "apps", "ui"];

/** The phone harness's Android: a phone computer when its setting names no image. */
export const PHONE_IMAGE = "android";

/** The phone harness API's base URL: https alone. */
export const PHONE_HARNESS_URL = "https://api.phone-harness.com";

export const PHONE_HARNESS = defineProvider({
	id: "phone-harness",
	label: "Phone harness",
	keys: [{ name: "PHONE_HARNESS_API_KEY", option: "apiKey", required: true }],
	metered: true,
	usdPerHour: 0.05 * 60, // The phone harness bills five cents a minute (README, Phone harness).
	mounts: [],
	// The vendor's own network, open: it cannot be closed or narrowed.
	network: ["open"],
	capabilities: [{ kind: "android", groups: [...PHONE_GROUPS], isolation: "vm" }],
	defaultImage: { phone: PHONE_IMAGE },
	// The phones it rents, by session: the server's store backs this ledger, so a phone is never lost across restarts.
	ledger: { option: "ledger", sessionLimitEnv: "PHONE_HARNESS_SESSION_LIMIT" },
	// The calls a server makes for it: the paths of its REST API, and the longest session it rents (the provider's own default).
	calls: {
		option: "fetch",
		base: PHONE_HARNESS_URL,
		maxSessionSeconds: 30 * 60,
		operations: {
			create: { method: "POST", path: "/sessions" },
			"read-request": { method: "GET", path: "/sessions/requests/:key" },
			read: { method: "GET", path: "/sessions/:id" },
			end: { method: "DELETE", path: "/sessions/:id" },
			"adb-on": { method: "POST", path: "/sessions/:id/adb" },
			"adb-off": { method: "DELETE", path: "/sessions/:id/adb" },
			list: { method: "GET", path: "/sessions" },
			credit: { method: "GET", path: "/me" },
		},
	},
	// The phone is driven by adb from the server's machine (the module's adb option, adb on PATH by default). Google
	// builds platform-tools for x86-64 Linux, macOS and x86-64 Windows alone.
	hostCommand: { command: "adb", from: "Android platform-tools", builds: ["linux-x64", "darwin-x64", "darwin-arm64", "win32-x64"] },
	// The APKs every phone installs, files on this machine each pinned by its sha256: the operator's setting alone. And
	// what adb reads (ADB_ENV_NAMES), the only environment an adb the provider runs starts with.
	hostEnv: ["PHONE_HARNESS_APKS", ...ADB_ENV_NAMES],
	load: () => import("../phone-harness.js"),
});
