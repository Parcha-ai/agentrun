// The conformance suite on the phone-harness provider's cloud iPhone (kind ios, parked), over its fakes
// (test/fake-phone-harness.mjs, test/fake-iphone.mjs), as the suite stands: an iPhone that declares screen, input.touch
// and apps, with no tree, no keys and no fixture. This pins what the suite makes of it today, skips included, so a change
// to either side shows here. On the owner's iPhone, which is never wiped, the run only looks: it changes no setting.
// The account holds one iPhone, so the module runs it one computer at a time (conformanceConcurrency): the run's shared
// iPhone makes way for each case's own, and the cases that need two at once skip as a single-device provider's.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { main } from "../dist/conformance/cli.js";
import { formatReport } from "../dist/index.js";
import { fakePhoneHarness, IPHONE_ID, KEY } from "./fake-phone-harness.mjs";

const phoneModule = await import("../dist/conformance/phone-harness.js");
const PHONE_MODULE_URL = new URL("../dist/conformance/phone-harness.js", import.meta.url).href;

const statuses = (report) => Object.fromEntries(report.results.map((r) => [r.id, r.status]));
const reasonOf = (report, id) => report.results.find((r) => r.id === id)?.reason ?? "";

/** The 12 cases that make a computer of their own: on the account's one iPhone, the run's shared one must make way. */
const OWN_COMPUTER = ["provider.create-release", "provider.create-retried", "provider.create-after-release", "provider.attach", "provider.list", "provider.stop", "provider.detach", "provider.network-change", "provider.network-switch", "provider.network-open", "provider.release-older", "drift.version"];
/** Of those, the two that need two computers alive at once. */
const TWO_AT_ONCE = ["provider.attach", "provider.release-older"];
const LOOKS_ONLY = ["health.hello", "health.ping", "health.unknown-method", "health.kind-consistent", "health.kind-served", "health.declared", "provider.check-refuses", "drift.hello-matches", "screen.screenshot-size", "screen.watch"];

const sink = () => {
	let text = "";
	return {
		write: (chunk, done) => {
			text += chunk;
			done?.();
			return true;
		},
		text: () => text,
	};
};

/**
 * The conformance CLI on the fake account, which holds one iPhone that one session at a time holds (409
 * profile_running), as the vendor's docs say; a DELETE ends a session asynchronously (it stays closing for a few reads,
 * as Android's live run 7 showed). provider is a registry id or a module path, read from a fresh directory.
 */
async function runCli(provider, argv = []) {
	// The run's clock, read by provider.list against what the vendor reports: a wait here takes no time and moves no
	// clock (the end counts reads, not seconds), so the fake's deadlines stay on the run's clock with no real sleep.
	const clock = { now: () => Date.now(), sleep: async () => {} };
	const fake = fakePhoneHarness({ iphones: [IPHONE_ID], endLag: 3, clock });
	const dir = mkdtempSync(join(tmpdir(), "phone-ios-conformance-"));
	const env = {
		[phoneModule.PHONE_ENV.live]: "1",
		[phoneModule.PHONE_ENV.key]: KEY,
		[phoneModule.PHONE_ENV.platform]: "ios",
		[phoneModule.PHONE_ENV.ledger]: join(dir, "ledger.json"),
	};
	const out = sink();
	const err = sink();
	const code = await main(["--provider", provider, "--json", ...argv], { stdout: out, stderr: err, cwd: dir, providerOptions: { env, fetch: fake.fetch, now: clock.now, sleep: clock.sleep } });
	assert.equal(err.text(), "");
	return { code, report: JSON.parse(out.text()), fake, dir };
}

/** The iPhone only looks: it was sent no tap, no text and no setting. */
const onlyLooked = (fake) => {
	const sent = new Set(fake.iphone.ops().map(([op]) => op));
	assert.deepEqual([...sent].filter((op) => !["screen.capture", "apps.list", "apps.current"].includes(op)), [], "the run only looks: no tap, no typing, no setting changed");
};

test("the phone module runs a cloud iPhone one computer at a time, and leaves Android's run uncapped", () => {
	assert.equal(phoneModule.conformanceConcurrency({ env: { [phoneModule.PHONE_ENV.platform]: "ios" } }), 1);
	assert.equal(phoneModule.conformanceConcurrency({ env: { [phoneModule.PHONE_ENV.platform]: "android" } }), undefined);
	assert.equal(phoneModule.conformanceConcurrency({ env: {} }), undefined);
});

test("a cloud iPhone, one session at a time: the run's iPhone makes way, 10 of the cases that make their own pass, the 2 that need two at once skip as a single-device provider's, and only touch and apps keep Core from partial", { timeout: 120_000 }, async () => {
	const { code, report, fake } = await runCli("phone-harness");
	const got = statuses(report);
	const shown = formatReport(report);
	// Core fails on three skips of the iPhone's own, none of them the cap's: a tap or a swipe has nothing to be seen by,
	// and the suite knows no stock app for ios. Every other Core case passes, or skips for the cap and is set apart.
	assert.equal(report.core, "fail", shown);
	assert.equal(code, 1);
	const apart = (r) => r.status === "skip" && (r.undeclared !== undefined || r.os !== undefined || r.capped !== undefined);
	assert.deepEqual(report.results.filter((r) => r.level === "core" && r.status !== "pass" && !apart(r)).map((r) => r.id), ["touch.tap", "touch.swipe", "apps.launch-terminate"], shown);
	assert.match(shown, /^core FAIL 20\/24 /m);
	assert.deepEqual(report.computers, { peak: 1, cap: 1 }, shown);
	assert.deepEqual(report.results.filter((r) => r.status === "fail").map((r) => r.id), [], shown);
	for (const id of OWN_COMPUTER.filter((id) => !TWO_AT_ONCE.includes(id))) assert.equal(got[id], "pass", `${id}: ${reasonOf(report, id)}`);
	for (const id of TWO_AT_ONCE) {
		const r = report.results.find((one) => one.id === id);
		assert.deepEqual([r.status, r.capped], ["skip", 1], id);
		assert.equal(r.reason, "single-device provider: this case needs more than 1 computer alive at once, and the run holds 1", id);
		assert.match(shown, new RegExp(`- ${id.replace(".", "\\.")}: single-device provider: `), id);
	}
	assert.equal(report.results.find((r) => r.id === "provider.attach").level, "core");
	for (const id of [...LOOKS_ONLY, "health.no-key-in-errors"]) assert.equal(got[id], "pass", `${id}: ${reasonOf(report, id)}`);
	// A tap or a swipe has nothing to be seen by on an iPhone that declares neither files nor ui; and the suite knows no
	// stock app for ios, so the apps case skips before its terminate, which the iPhone refuses in words.
	for (const id of ["touch.tap", "touch.swipe"]) assert.deepEqual([got[id], reasonOf(report, id)], ["skip", "no way to observe the effect: declare files or ui"], id);
	assert.deepEqual([got["apps.launch-terminate"], reasonOf(report, "apps.launch-terminate")], ["skip", "no stock app is known for a ios computer"]);
	for (const group of ["exec", "files", "input.keys", "ui"]) assert.ok(report.undeclared.includes(group), group);
	assert.deepEqual([report.cleanup.left, report.cleanup.errors], [[], []], shown);
	assert.ok([...fake.sessions.values()].every((s) => s.state === "closing"), "every session the run started is ending");
	onlyLooked(fake);
});

test("--concurrency on the command line stands over the module's: two at once on the one iPhone meets the vendor's profile_running", { timeout: 120_000 }, async () => {
	const { report } = await runCli("phone-harness", ["--concurrency", "2", "--only", "provider.attach"]);
	assert.equal(report.computers.cap, 2);
	const [attach] = report.results;
	assert.deepEqual([attach.id, attach.status, attach.capped], ["provider.attach", "fail", undefined], attach.reason);
	assert.match(attach.reason, /\(profile_running\)$/);
});

test("a module that sets no concurrency runs uncapped, as before: Core fails every case that makes a computer beside the run's shared one, on the vendor's profile_running", { timeout: 120_000 }, async () => {
	// The phone module but its concurrency: what a provider's module that sets none gives the CLI.
	const dir = mkdtempSync(join(tmpdir(), "phone-ios-uncapped-"));
	const path = join(dir, "phone-uncapped.mjs");
	writeFileSync(path, `export { createProvider, createDriftedProvider, conformanceImage, conformanceNotes, ENV } from ${JSON.stringify(PHONE_MODULE_URL)};\n`);
	const { code, report, fake } = await runCli(path);
	const got = statuses(report);
	const shown = formatReport(report);
	assert.equal(report.core, "fail", shown);
	assert.equal(code, 1);
	assert.equal(report.computers.cap, undefined, "no cap: the run is as it was before the module could set one");
	// The run's shared iPhone holds the account's one iPhone, so each case's own create meets 409 profile_running: a
	// limit in the vendor's words, never another failure.
	const failed = report.results.filter((r) => r.status === "fail");
	assert.deepEqual(failed.map((r) => r.id), OWN_COMPUTER, shown);
	for (const r of failed) assert.match(r.reason, /limit\b.*that phone is running in another session \(profile_running\)$/, r.id);
	assert.ok(report.results.every((r) => r.capped === undefined), "no case skipped for a cap the run was never given");
	for (const id of LOOKS_ONLY) assert.equal(got[id], "pass", `${id}: ${reasonOf(report, id)}`);
	assert.deepEqual(report.cleanup.left, []);
	onlyLooked(fake);
});

test("--kind phone on a cloud iPhone fails, and says why: no case of input.touch or apps passed, and nothing failed", { timeout: 120_000 }, async () => {
	const { code, report } = await runCli("phone-harness", ["--kind", "phone"]);
	assert.equal(code, 1);
	assert.equal(report.kindVerdict.kind, "phone");
	assert.equal(report.kindVerdict.verdict, "fail", formatReport(report));
	assert.deepEqual(
		report.kindVerdict.reasons,
		[
			"touch.tap was skipped: no way to observe the effect: declare files or ui",
			"touch.swipe was skipped: no way to observe the effect: declare files or ui",
			"no case of input.touch passed",
			"apps.launch-terminate was skipped: no stock app is known for a ios computer",
			"no case of apps passed",
		],
		formatReport(report),
	);
	assert.deepEqual(report.cleanup.left, []);
});
