// The router's measured table (route.ts RouteRow): a row for a provider and kind, optionally for an exact type and image,
// from the live conformance and bench
// sweep, each saying where it was measured from and when. "us" is one host in the US; "render" is a service on Render
// that dials the computer out (the providers whose computers reach the server, not the other way). A number holds for a
// caller near the place it was measured from, so the router ranks rows from the caller's region first. Data only: a
// sweep replaces it whole, and a release ships it: nothing fetches a newer one at run time. Its age is its own, never the
// clock's: the router counts a conformance pass within its maxAgeDays of the newest measurement for the requested type
// (or for the default sweep), so an old install
// ranks as a new one does. A provider with no row is offered after every measured one that passed; a row with no pass is
// offered after those, demoted; a pass older than the router's age, by this table's own dates, is not offered at all.
// usdPerHour is set only where the sweep read a published price.
import type { RouteRow } from "./route.js";

export const ROUTE_TABLE: readonly RouteRow[] = [
	{ provider: "agent37", kind: "sandbox", measuredFrom: "us", measuredAt: "2026-12-05T16:10:52Z", bootMs: 3246, rttMs: 52.3, conformancePassedAt: "2026-12-05T16:10:52Z" },
	{ provider: "boxd", kind: "sandbox", measuredFrom: "us", measuredAt: "2026-12-05T18:46:44Z", bootMs: 1440, rttMs: 10.3, conformancePassedAt: "2026-12-05T19:31:28Z" },
	{ provider: "browserbase", kind: "browser", measuredFrom: "us", measuredAt: "2026-12-05T16:33:54Z", bootMs: 1299, rttMs: 356, conformancePassedAt: "2026-12-05T16:33:54Z" },
	{ provider: "daytona", kind: "sandbox", measuredFrom: "us", measuredAt: "2026-12-05T16:12:47Z", bootMs: 912, rttMs: 40.6, conformancePassedAt: "2026-12-05T17:51:14Z" },
	// Daytona's sized snapshots, each its exact type: bootMs is the median of 10 serial TTI computers (conformance --tti),
	// with no round trip measured; usdPerHour is the snapshot's vCPUs, memory and disk past 5 GiB at daytona.io/pricing's rates.
	{ provider: "daytona", kind: "sandbox", setting: { type: "daytona-small", image: "daytona-small" }, measuredFrom: "us", measuredAt: "2026-12-13T11:24:27Z", bootMs: 1751, usdPerHour: 0.0666, conformancePassedAt: "2026-12-13T11:16:45Z" },
	{ provider: "daytona", kind: "sandbox", setting: { type: "daytona-medium", image: "daytona-medium" }, measuredFrom: "us", measuredAt: "2026-12-13T11:25:25Z", bootMs: 966, usdPerHour: 0.165924, conformancePassedAt: "2026-12-13T11:16:47Z" },
	{ provider: "daytona", kind: "sandbox", setting: { type: "daytona-large", image: "daytona-large" }, measuredFrom: "us", measuredAt: "2026-12-13T11:26:26Z", bootMs: 1844, usdPerHour: 0.33174, conformancePassedAt: "2026-12-13T11:16:49Z" },
	{ provider: "e2b", kind: "desktop", measuredFrom: "us", measuredAt: "2026-12-05T16:17:02Z", bootMs: 3109, rttMs: 88.1, conformancePassedAt: "2026-12-05T16:17:02Z" },
	{ provider: "fly", kind: "sandbox", measuredFrom: "render", measuredAt: "2026-12-05T16:58:21Z", bootMs: 9866, usdPerHour: 0.05724, conformancePassedAt: "2026-12-05T16:58:21Z" },
	{ provider: "freestyle", kind: "sandbox", measuredFrom: "render", measuredAt: "2026-12-05T19:27:49Z", bootMs: 629, rttMs: 97.4, conformancePassedAt: "2026-12-05T19:27:49Z" },
	{ provider: "groundbox", kind: "sandbox", measuredFrom: "us", measuredAt: "2026-12-05T16:04:28Z", bootMs: 1153, rttMs: 92.6, conformancePassedAt: "2026-12-05T16:04:28Z" },
	{ provider: "maritime", kind: "sandbox", measuredFrom: "render", measuredAt: "2026-12-05T17:47:56Z", bootMs: 2236, rttMs: 149.5 },
	{ provider: "modal", kind: "sandbox", measuredFrom: "us", measuredAt: "2026-12-05T16:27:56Z", bootMs: 716, rttMs: 16.2, conformancePassedAt: "2026-12-05T16:27:56Z" },
	{ provider: "morph", kind: "sandbox", measuredFrom: "us", measuredAt: "2026-12-05T16:22:27Z", bootMs: 3745, rttMs: 131, conformancePassedAt: "2026-12-05T16:22:27Z" },
	{ provider: "orgo", kind: "desktop", measuredFrom: "us", measuredAt: "2026-12-05T16:46:29Z", bootMs: 6479, rttMs: 41.5, conformancePassedAt: "2026-12-05T16:46:29Z" },
	{ provider: "render", kind: "sandbox", measuredFrom: "render", measuredAt: "2026-12-05T18:15:24Z", bootMs: 2163, rttMs: 240.2, conformancePassedAt: "2026-12-05T18:15:24Z" },
	{ provider: "smolcloud", kind: "sandbox", measuredFrom: "us", measuredAt: "2026-12-05T16:35:33Z", bootMs: 4429, rttMs: 136.7, conformancePassedAt: "2026-12-05T16:35:33Z" },
];
