// The conformance suite on the phone-harness provider's cloud iPhone (kind ios, parked), over its fakes
// (test/fake-phone-harness.mjs, test/fake-iphone.mjs), as the suite stands: an iPhone that declares screen, input.touch
// and apps, with no tree, no keys and no fixture. This pins what the suite makes of it today, red included, so a change
// to either side shows here. On the owner's iPhone, which is never wiped, the run only looks: it changes no setting.
import assert from "node:assert/strict";
import test from "node:test";
import { conformanceCases, formatReport, runConformance } from "../dist/index.js";
import { fakePhoneHarness, IPHONE_ID, KEY } from "./fake-phone-harness.mjs";

const { create, memoryLedger } = await import("../dist/phone-harness.js");

const statuses = (report) => Object.fromEntries(report.results.map((r) => [r.id, r.status]));
const reasonOf = (report, id) => report.results.find((r) => r.id === id)?.reason ?? "";

/**
 * The fake account holds one iPhone, which one session at a time holds (409 profile_running), as the vendor's docs say,
 * and a DELETE ends a session asynchronously (it stays closing for a few reads, as Android's live run 7 showed).
 */
async function iphoneProvider(fakeOptions = {}) {
	// The run's clock, read by provider.list against what the vendor reports: a wait here takes no time and moves no
	// clock (the end counts reads, not seconds), so the fake's deadlines stay on the run's clock with no real sleep.
	const clock = { now: () => Date.now(), sleep: async () => {} };
	const fake = fakePhoneHarness({ iphones: [IPHONE_ID], endLag: 3, clock, ...fakeOptions });
	const options = { apiKey: KEY, platform: "ios", fetch: fake.fetch, ledger: memoryLedger(), now: clock.now, sleep: clock.sleep, maxLifetimeMs: 10 * 60_000 };
	return { fake, provider: await create(options), drifted: await create({ ...options, daemonVersion: "0.0.0-drift" }) };
}

test("a cloud iPhone, one session at a time: Core fails every case that makes a computer beside the run's shared one, on the vendor's profile_running; the rest passes or skips in words", { timeout: 120_000 }, async () => {
	const { fake, provider, drifted } = await iphoneProvider();
	const report = await runConformance(provider, { image: "ios", drifted: () => drifted, patience: 5000, cases: conformanceCases });
	const got = statuses(report);
	assert.equal(report.core, "fail", formatReport(report));
	// The run's shared iPhone holds the account's one iPhone, so each case's own create meets 409 profile_running: a
	// limit in the vendor's words, never another failure.
	const failed = report.results.filter((r) => r.status === "fail");
	assert.deepEqual(
		failed.map((r) => r.id),
		["provider.create-release", "provider.create-retried", "provider.create-after-release", "provider.attach", "provider.list", "provider.stop", "provider.detach", "provider.network-change", "provider.network-switch", "provider.network-open", "provider.release-older", "drift.version"],
		formatReport(report),
	);
	for (const r of failed) assert.match(r.reason, /limit\b.*that phone is running in another session \(profile_running\)$/, r.id);
	for (const id of ["health.hello", "health.ping", "health.unknown-method", "health.kind-consistent", "health.kind-served", "health.declared", "provider.check-refuses", "drift.hello-matches", "screen.screenshot-size", "screen.watch"]) {
		assert.equal(got[id], "pass", `${id}: ${reasonOf(report, id)}`);
	}
	// A tap or a swipe has nothing to be seen by on an iPhone that declares neither files nor ui; and the suite knows no
	// stock app for ios, so the apps case skips before its terminate, which the iPhone refuses in words.
	for (const id of ["touch.tap", "touch.swipe"]) assert.deepEqual([got[id], reasonOf(report, id)], ["skip", "no way to observe the effect: declare files or ui"], id);
	assert.deepEqual([got["apps.launch-terminate"], reasonOf(report, "apps.launch-terminate")], ["skip", "no stock app is known for a ios computer"]);
	for (const group of ["exec", "files", "input.keys", "ui"]) assert.ok(report.undeclared.includes(group), group);
	assert.deepEqual(report.cleanup.left, []);
	assert.ok([...fake.sessions.values()].every((s) => s.state === "closing"), "every session the run started is ending");
	const sent = new Set(fake.iphone.ops().map(([op]) => op));
	assert.deepEqual([...sent].filter((op) => !["screen.capture", "apps.list", "apps.current"].includes(op)), [], "the run only looks: no tap, no typing, no setting changed");
});

test("--kind phone on a cloud iPhone fails, and says why: the vendor's profile_running, and no case of input.touch or apps passed", { timeout: 120_000 }, async () => {
	const { provider, drifted } = await iphoneProvider();
	const report = await runConformance(provider, { image: "ios", drifted: () => drifted, patience: 5000, kind: "phone" });
	assert.equal(report.kindVerdict.kind, "phone");
	assert.equal(report.kindVerdict.verdict, "fail", formatReport(report));
	const reasons = report.kindVerdict.reasons;
	assert.ok(reasons.includes("no case of input.touch passed"), reasons.join("\n"));
	assert.ok(reasons.includes("no case of apps passed"), reasons.join("\n"));
	for (const r of reasons.filter((r) => / failed: /.test(r))) assert.match(r, /\(profile_running\)$/, r);
	assert.deepEqual(report.cleanup.left, []);
});
