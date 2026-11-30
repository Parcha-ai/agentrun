// The conformance runner, its report and its CLI against a fake provider and fake daemon (test/fake-computer.mjs):
// no Docker, no daemon binary.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createPrivateKey } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { conformanceCases, formatReport, runConformance } from "../dist/index.js";
import { main, plantSecrets } from "../dist/conformance/cli.js";
import { fakeComputers } from "./fake-computer.mjs";

const IMAGE = "debian:bookworm-slim";
const HERE = fileURLToPath(new URL(".", import.meta.url));
const CLI = fileURLToPath(new URL("../dist/conformance/cli.js", import.meta.url));
const GROUPS = ["health", "exec", "files", "process", "provider", "drift", "isolation", "mount", "screen", "input", "touch", "apps", "ui", "lifetime", "gpu"];
const PROTOCOL_GROUPS = ["exec", "files", "processes", "screen", "input.pointer", "input.keys", "input.touch", "apps", "apps.install", "ui"];
const CAPABILITIES = [...PROTOCOL_GROUPS, "network:none", "network:open", "network:allow", "lifetime:janitor", "user:root", "user:uid", "release:stop", "persistence", "extend", "stream", "mount:bind", "mount:archil", "mount:sync", "vendor-agent", "secrets", "gpu"];
/** Groups with no Core case: lifetime's extend, the mount of the run's folder and GPUs are optional for every kind. */
const OPTIONAL_GROUPS = ["lifetime", "mount", "gpu"];

const pass = (id, extra = {}) => ({ id, level: "core", group: id.split(".")[0], needs: [], run: async () => {}, ...extra });
const statuses = (report) => Object.fromEntries(report.results.map((r) => [r.id, r.status]));
const reasons = (report) => Object.fromEntries(report.results.filter((r) => r.reason).map((r) => [r.id, r.reason]));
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

test("a case that passes is pass; one that throws is fail, with what it found as the reason", async () => {
	const { provider } = fakeComputers();
	const report = await runConformance(provider, {
		image: IMAGE,
		cases: [
			pass("health.echo", {
				run: async (t) => {
					t.equal((await t.exec(["echo", "hi", "there"])).out, "hi there\n", "echo's output");
					t.deepEqual(await t.call("ping", {}), {}, "ping");
				},
			}),
			pass("exec.two", { run: async (t) => t.equal(1, 2, "one and two") }),
			pass("exec.refused", { run: async (t) => t.ok(await t.client.call("process.read", { id: "p1", stream: "stdout", offset: 0 }), "process.read") }),
		],
	});
	assert.deepEqual(statuses(report), { "health.echo": "pass", "exec.two": "fail", "exec.refused": "fail" });
	assert.equal(reasons(report)["exec.two"], "one and two: expected 2, got 1");
	assert.match(reasons(report)["exec.refused"], /^process\.read: unsupported: process\.read is not a method/);
	assert.equal(report.core, "fail");
	assert.equal(report.provider, "fake");
	assert.equal(report.providerVersion, "1.0.0");
	assert.equal(report.image, IMAGE);
	assert.deepEqual(report.daemons, [{ computer: "fake-1", role: "shared", version: "1.0.0", os: "linux", arch: "amd64" }]);
	assert.deepEqual(
		report.results.map(({ id, level, group }) => [id, level, group]),
		[
			["health.echo", "core", "health"],
			["exec.two", "core", "exec"],
			["exec.refused", "core", "exec"],
		],
	);
});

test("a Core case whose needs its kind requires fails in words when the provider or the daemon lacks one; any other undeclared need is skip", async () => {
	const { provider } = fakeComputers({ groups: ["exec", "files"], network: ["none", "open"], lifetime: "vendor", hello: { groups: ["exec"] } });
	let ran = 0;
	const count = async () => void ran++;
	const report = await runConformance(provider, {
		image: IMAGE,
		cases: [
			pass("exec.argv", { needs: ["exec"], run: count }),
			pass("files.read", { needs: ["files"], run: count }),
			pass("process.start", { needs: ["processes"], run: count }),
			pass("provider.open", { level: "full", needs: ["network:open"], run: count }),
			pass("provider.allow", { level: "full", needs: ["network:allow"], run: count }),
			pass("provider.janitor", { level: "full", needs: ["lifetime:janitor"], run: count }),
			pass("exec.root", { level: "full", needs: ["exec", "user:root"], run: count }),
		],
	});
	assert.equal(ran, 2);
	assert.deepEqual(statuses(report), {
		"exec.argv": "pass",
		"files.read": "fail",
		"process.start": "fail",
		"provider.open": "pass",
		"provider.allow": "skip",
		"provider.janitor": "skip",
		"exec.root": "skip",
	});
	assert.deepEqual(reasons(report), {
		"files.read": "a linux computer with daemon pid1 must declare files: the daemon's hello does not declare files",
		"process.start": "a linux computer with daemon pid1 must declare processes: the provider does not declare processes",
		"provider.allow": "the provider does not declare network:allow",
		"provider.janitor": 'the provider declares lifetime "vendor", not lifetime:janitor',
		"exec.root": "the provider does not declare user:root",
	});
	assert.equal(report.core, "fail", "a Core case missing what its kind requires is not a Core pass");
	assert.deepEqual(report.undeclared, ["network:allow", "lifetime:janitor", "user:root"]);
	assert.deepEqual(
		report.results.filter((r) => r.undeclared).map((r) => [r.id, r.undeclared]),
		[["provider.allow", ["network:allow"]], ["provider.janitor", ["lifetime:janitor"]], ["exec.root", ["user:root"]]],
		"each skip names the needs that were not declared",
	);
});

test("Core passes when every Core case passes, whatever Full skips", async () => {
	const { provider } = fakeComputers();
	const report = await runConformance(provider, {
		image: IMAGE,
		cases: [pass("health.ping"), pass("provider.allow", { level: "full", needs: ["network:allow"] })],
	});
	assert.equal(report.core, "pass");
	assert.deepEqual(report.undeclared, ["network:allow"]);
});

test("every computer the run made is deleted, even when a case throws or hangs; each carries the run's label", async () => {
	const fake = fakeComputers();
	const report = await runConformance(fake.provider, {
		image: IMAGE,
		caseTimeoutMs: 500,
		cases: [
			pass("provider.throws", {
				run: async (t) => {
					await t.create();
					await t.create({ labels: { role: "second" } });
					await t.connect();
					throw new Error("it broke halfway");
				},
			}),
			pass("provider.fresh", { computer: "fresh", run: async (t) => t.assert(t.ref.name !== undefined, "a ref") }),
			pass("provider.hangs", {
				run: async (t) => {
					await t.create();
					await new Promise((resolve) => t.signal.addEventListener("abort", resolve));
					await new Promise(() => {});
				},
			}),
		],
	});
	assert.deepEqual(statuses(report), { "provider.throws": "fail", "provider.fresh": "pass", "provider.hangs": "fail" });
	assert.equal(reasons(report)["provider.throws"], "it broke halfway");
	assert.match(reasons(report)["provider.hangs"], /did not finish within 0\.5 s/);
	assert.equal(fake.made.length, 5, "the shared computer and four of the cases'");
	const [label] = Object.entries(fake.made[0].labels);
	assert.equal(label[0], "agentrun.conformance");
	assert.match(label[1], /^[0-9a-f]{12}$/);
	for (const { labels } of fake.made) assert.equal(labels["agentrun.conformance"], label[1]);
	const runner = fake.made[0].labels["agentrun.conformance.runner"];
	assert.match(String(runner), /^[0-9a-f]{12}$/, "the runner's own id, beside the run's");
	for (const { labels } of fake.made) assert.equal(labels["agentrun.conformance.runner"], runner);
	assert.deepEqual(fake.alive(), []);
	assert.equal(fake.open(), 0, "every connection was closed");
	assert.deepEqual(report.cleanup.left, []);
	assert.deepEqual(report.cleanup.errors, []);
	assert.equal(report.cleanup.deleted.length, 5);
	assert.deepEqual(
		fake.calls.filter(([kind]) => kind === "list").at(-1),
		["list", { "agentrun.conformance": label[1], "agentrun.conformance.runner": runner }],
		"the run checks, by its labels, that nothing of its own is left",
	);
});

test("two runners given one --run (two processes on one before file's id): the first to end sweeps only its own computers, and the second's runs on", async () => {
	const fake = fakeComputers();
	const run = "0123456789ab";
	const up = Promise.withResolvers();
	const firstEnded = Promise.withResolvers();
	const second = runConformance(fake.provider, {
		image: IMAGE,
		run,
		cases: [
			pass("provider.outlives", {
				computer: "fresh",
				run: async (t) => {
					up.resolve(t.ref.name);
					await firstEnded.promise;
					t.assert(fake.alive().includes(t.ref.name), "the second runner's computer is still there after the first runner's end");
				},
			}),
		],
	});
	const name = await up.promise;
	// The first runner's end: its janitor sweep, past every deadline, and its list of what is left, both by its labels.
	const first = await runConformance(fake.provider, { image: IMAGE, run, cases: [pass("health.quick", { computer: "none" })] });
	firstEnded.resolve();
	const report = await second;
	assert.deepEqual(statuses(report), { "provider.outlives": "pass" }, JSON.stringify(reasons(report)));
	assert.ok(!first.cleanup.deleted.includes(name), `the first runner deleted the second's computer ${name}: ${JSON.stringify(first.cleanup)}`);
	assert.deepEqual(first.cleanup.left, [], "the first runner lists only its own computers at its end");
	assert.deepEqual(first.cleanup.errors, []);
	assert.equal(fake.made.find((one) => one.name === name)?.labels["agentrun.conformance"], run, "both runners' computers carry the run's id");
	assert.deepEqual(fake.alive(), [], "the second runner's own end removed its computer");
});

test("the janitor's sweep, scoped to the run's label, ends a computer a case made behind the runner's back", async () => {
	const fake = fakeComputers();
	const report = await runConformance(fake.provider, {
		image: IMAGE,
		cases: [pass("provider.direct", { computer: "none", run: async (t) => t.ok(await t.provider.create(t.spec()), "create") })],
	});
	assert.equal(statuses(report)["provider.direct"], "pass");
	assert.deepEqual(fake.alive(), []);
	assert.deepEqual(report.cleanup.left, []);
	assert.equal(report.core, "pass");
});

test("a computer the run cannot delete is named in the report, and Core fails", async () => {
	const fake = fakeComputers({ keepOnRelease: true, lifetime: "vendor" });
	const report = await runConformance(fake.provider, { image: IMAGE, cases: [pass("health.ping")] });
	assert.equal(statuses(report)["health.ping"], "pass");
	assert.deepEqual(report.cleanup.left, ["fake-1"]);
	assert.equal(report.core, "fail");
	assert.match(formatReport(report), /left fake-1/);
});

test("when no computer can be made, every case that needs one fails with create's words; the rest run", async () => {
	const fake = fakeComputers({ failCreate: "no capacity in this region" });
	const report = await runConformance(fake.provider, {
		image: IMAGE,
		cases: [pass("health.ping"), pass("provider.check", { computer: "none", run: async (t) => t.equal(t.provider.check(t.spec()).length, 0, "refusals") })],
	});
	assert.deepEqual(statuses(report), { "health.ping": "fail", "provider.check": "pass" });
	assert.match(reasons(report)["health.ping"], /no computer: create was refused: no capacity in this region/);
	assert.deepEqual(report.daemons, []);
	assert.equal(report.core, "fail");
});

test("only runs the groups or case ids named", async () => {
	const { provider } = fakeComputers();
	const cases = [pass("health.ping"), pass("exec.argv"), pass("files.read"), pass("files.write")];
	assert.deepEqual(Object.keys(statuses(await runConformance(provider, { image: IMAGE, cases, only: ["files"] }))), ["files.read", "files.write"]);
	const report = await runConformance(provider, { image: IMAGE, cases, only: ["health", "files.write"] });
	assert.deepEqual(Object.keys(statuses(report)), ["health.ping", "files.write"]);
	assert.deepEqual(report.only, ["health", "files.write"]);
});

test("the drift cases get the drifted provider when one is given, and skip in words when not", async () => {
	const fake = fakeComputers();
	const other = fakeComputers({ version: "0.9.0" });
	const drift = pass("drift.version", { computer: "none", run: async (t) => t.equal((await t.drifted()).version, "0.9.0", "the drifted version") });
	assert.equal(statuses(await runConformance(fake.provider, { image: IMAGE, cases: [drift], drifted: () => other.provider }))["drift.version"], "pass");
	const without = await runConformance(fake.provider, { image: IMAGE, cases: [drift] });
	assert.equal(statuses(without)["drift.version"], "skip");
	assert.match(reasons(without)["drift.version"], /no drifted provider was given/);
	assert.equal(without.core, "fail");
});

test("an aborted run ends what it made and reports the cases it did not run as failed", async () => {
	const fake = fakeComputers();
	const controller = new AbortController();
	const report = await runConformance(fake.provider, {
		image: IMAGE,
		signal: controller.signal,
		cases: [pass("health.one", { run: async () => controller.abort() }), pass("health.two")],
	});
	assert.equal(statuses(report)["health.two"], "fail");
	assert.match(reasons(report)["health.two"], /the run was aborted/);
	assert.deepEqual(fake.alive(), []);
});

// Its own timeout: a regression fails here in 10 s, not after the 180 s case timeout it guards against.
test("an abort while the run's shared computer is still being made ends the wait at once, not at the case timeout", { timeout: 10_000 }, async () => {
	// Ctrl-C during setup: the provider's create never answers, so only the run's signal can end the wait.
	const fake = fakeComputers({ createHangs: true });
	const controller = new AbortController();
	setTimeout(() => controller.abort(), 100);
	const started = Date.now();
	const report = await runConformance(fake.provider, { image: IMAGE, signal: controller.signal, cases: [pass("health.one")], cleanupTimeoutMs: 500 });
	const took = Date.now() - started;
	assert.ok(took < 5_000, `the run ended ${took} ms after it started; the abort came at 100 ms and the case timeout is 180 s`);
	assert.equal(statuses(report)["health.one"], "fail");
	assert.deepEqual(fake.alive(), [], "nothing made is left alive");
});

test("the report prints one line per level and group, failures and skips under it, and the verdict", async () => {
	const { provider } = fakeComputers();
	const report = await runConformance(provider, {
		image: IMAGE,
		cases: [
			pass("health.hello"),
			pass("health.ping"),
			pass("exec.argv", { run: async (t) => t.equal(1, 2, "one and two") }),
			pass("exec.streams"),
			pass("provider.open", { level: "full", needs: ["network:open"] }),
			pass("provider.janitor", { level: "full", needs: ["lifetime:janitor"] }),
		],
	});
	const lines = formatReport(report).trimEnd().split("\n");
	assert.equal(lines[0], "computer conformance · fake · linux, daemon pid1 · computerd 1.0.0 linux/amd64");
	assert.match(lines[1], /^core health +hello ping +✓ 2$/);
	assert.match(lines[2], /^core exec +argv streams +✓ 1 ✗ 1$/);
	assert.equal(lines[3], "  ✗ exec.argv: one and two: expected 2, got 1");
	assert.match(lines[4], /^full provider +open janitor +✓ 1 - 1$/);
	assert.equal(lines[5], "  - provider.open: the provider does not declare network:open");
	assert.equal(lines.at(-1), "core FAIL 3/4 · full 1/2 · network:open not declared");
	const passing = await runConformance(provider, { image: IMAGE, cases: [pass("health.ping")], only: ["health"] });
	assert.equal(formatReport(passing).trimEnd().split("\n").at(-1), "core PASS 1/1 · full: none run · only health");
});

test("the CLI loads a provider module by path, prints the report, and exits 0 when Core passes", async () => {
	const out = sink();
	const code = await main(["--provider", "./fixtures/fake-provider.mjs"], { stdout: out, cwd: HERE, cases: [pass("health.ping")] });
	assert.equal(code, 0);
	assert.match(out.text(), /^computer conformance · fake-module · linux, daemon pid1 · computerd 1\.0\.0 linux\/amd64\n/);
	assert.match(out.text(), /core PASS 1\/1/);
});

test("a run takes the id the live sweep's --before minted (options.run, the CLI's --run): every computer it makes carries it", async () => {
	const seen = [];
	const label = pass("health.label", { run: async (t) => seen.push(t.spec().labels["agentrun.conformance"]) });
	const fake = fakeComputers();
	const report = await runConformance(fake.provider, { image: IMAGE, run: "0123456789ab", cases: [label] });
	assert.equal(report.core, "pass");
	assert.ok(fake.made.length > 0);
	for (const { labels } of fake.made) assert.equal(labels["agentrun.conformance"], "0123456789ab");
	assert.deepEqual(seen, ["0123456789ab"]);
	await assert.rejects(runConformance(fakeComputers().provider, { image: IMAGE, run: "not-an-id", cases: [label] }), /options\.run is a run id the live sweep's --before mints, 12 hex characters; got "not-an-id"/);
	assert.equal(await main(["--provider", "./fixtures/fake-provider.mjs", "--run", "ba9876543210"], { stdout: sink(), cwd: HERE, cases: [label] }), 0);
	assert.equal(seen.at(-1), "ba9876543210", "the CLI's --run is the run's id");
	await main(["--provider", "./fixtures/fake-provider.mjs"], { stdout: sink(), cwd: HERE, cases: [label] });
	assert.match(seen.at(-1), /^[0-9a-f]{12}$/, "without it, a fresh id");
	assert.notEqual(seen.at(-1), "ba9876543210");
});

test("--long runs the long cases; without it they skip in words that name the flag, and --exec-stream refuses it", async () => {
	const long = pass("lifetime.waits", { level: "full", group: "lifetime", run: async (t) => t.long("it waits on a vendor's timer") });
	const json = async (argv) => {
		const out = sink();
		await main(["--provider", "./fixtures/fake-provider.mjs", "--json", ...argv], { stdout: out, cwd: HERE, cases: [pass("health.ping"), long] });
		return JSON.parse(out.text()).results.find((r) => r.id === "lifetime.waits");
	};
	assert.deepEqual(await json(["--long"]), { id: "lifetime.waits", level: "full", group: "lifetime", status: "pass" });
	const skipped = await json([]);
	assert.equal(skipped.status, "skip");
	assert.equal(skipped.reason, "a long case (it waits on a vendor's timer): run with --long (or options.long), as the live sweep does");
	const err = sink();
	assert.equal(await main(["--provider", "e2b", "--exec-stream", "--machine", "m", "--long"], { stdout: sink(), stderr: err }), 2);
	assert.match(err.text(), /--exec-stream runs alone: drop --long/);
});

test("a module's conformanceImage() is the run's image unless --image names one, and its conformanceNotes go in the report", async () => {
	const out = sink();
	assert.equal(await main(["--provider", "./fixtures/noted-provider.mjs", "--json"], { stdout: out, cwd: HERE, cases: [pass("health.ping")] }), 0);
	const report = JSON.parse(out.text());
	assert.equal(report.image, "module-image");
	assert.deepEqual(report.notes, ["a stop deletes on this configuration: the provider declares stopDeletes"]);
	const named = sink();
	const { asked } = await import("./fixtures/noted-provider.mjs");
	const before = asked.image;
	assert.equal(await main(["--provider", "./fixtures/noted-provider.mjs", "--json", "--image", "alpine:3.20"], { stdout: named, cwd: HERE, cases: [pass("health.ping")] }), 0);
	assert.equal(JSON.parse(named.text()).image, "alpine:3.20", "--image wins");
	assert.equal(asked.image, before, "and the module's image is never asked for (Agent37's registers a template)");
	const text = sink();
	assert.equal(await main(["--provider", "./fixtures/noted-provider.mjs"], { stdout: text, cwd: HERE, cases: [pass("health.ping")] }), 0);
	const lines = text.text().trimEnd().split("\n");
	assert.equal(lines.at(-3), "note: a stop deletes on this configuration: the provider declares stopDeletes");
	assert.equal(lines.at(-2), "computers alive at once: 1 at most");
	assert.match(lines.at(-1), /^core PASS 1\/1/);
	const plain = sink();
	assert.equal(await main(["--provider", "./fixtures/fake-provider.mjs", "--json"], { stdout: plain, cwd: HERE, cases: [pass("health.ping")] }), 0);
	assert.equal(JSON.parse(plain.text()).image, "debian:bookworm-slim", "a module that names no image: the default");
	assert.equal(Object.hasOwn(JSON.parse(plain.text()), "notes"), false, "no notes, no field");
});

test("a module's conformanceClock is the run's clock, which its cases read and wait on, unless the CLI's caller gives one; one with no now() and sleep(ms) is refused", async () => {
	const seen = [];
	const read = pass("health.clock", { run: async (t) => {
		await t.clock.sleep(45_000);
		seen.push(t.clock.now());
	} });
	const { START } = await import("./fixtures/clocked-provider.mjs");
	assert.equal(await main(["--provider", "./fixtures/clocked-provider.mjs"], { stdout: sink(), cwd: HERE, cases: [read] }), 0);
	assert.deepEqual(seen, [START + 45_000], "the module's clock, moved on by the case's wait");
	const given = { now: () => 7, sleep: async () => {} };
	assert.equal(await main(["--provider", "./fixtures/clocked-provider.mjs"], { stdout: sink(), cwd: HERE, cases: [read], clock: given }), 0);
	assert.equal(seen.at(-1), 7, "the caller's clock wins");
	await main(["--provider", "./fixtures/fake-provider.mjs"], { stdout: sink(), cwd: HERE, cases: [pass("health.clock", { run: async (t) => seen.push(t.clock.now()) })] });
	assert.ok(Math.abs(seen.at(-1) - Date.now()) < 60_000, "a module with none: the wall clock");
	const err = sink();
	assert.equal(await main(["--provider", "./fixtures/bad-clock-provider.mjs"], { stdout: sink(), stderr: err, cwd: HERE, cases: [read] }), 2);
	assert.match(err.text(), /bad-clock-provider\.mjs: conformanceClock is not a clock: it has no now\(\) and sleep\(ms\)/);
});

test("what a provider says through its onNote option, the CLI gives it, and puts in the report's providerNotes", async () => {
	const out = sink();
	assert.equal(await main(["--provider", "./fixtures/release-note-provider.mjs", "--json"], { stdout: out, cwd: HERE, cases: [pass("health.ping")] }), 0);
	const report = JSON.parse(out.text());
	assert.ok(report.providerNotes.length >= 1, JSON.stringify(report.providerNotes));
	assert.match(report.providerNotes[0].computer, /./);
	assert.match(report.providerNotes[0].note, /not let go cleanly/);
	const plain = sink();
	assert.equal(await main(["--provider", "./fixtures/fake-provider.mjs", "--json"], { stdout: plain, cwd: HERE, cases: [pass("health.ping")] }), 0);
	assert.equal(Object.hasOwn(JSON.parse(plain.text()), "providerNotes"), false, "no note, no field");
	// Review (#1994, P2): the text report prints them too, beside the computers' notes; an unclean release is said there.
	const text = sink();
	await main(["--provider", "./fixtures/release-note-provider.mjs"], { stdout: text, cwd: HERE, cases: [pass("health.ping")] });
	assert.match(text.text(), new RegExp(`^provider note ${report.providerNotes[0].computer}: .*not let go cleanly`, "m"));
});

test("the CLI's --json prints the report object; a Core failure exits 1", async () => {
	const out = sink();
	const cases = [pass("health.ping"), pass("exec.argv", { run: async (t) => t.equal(1, 2, "one and two") })];
	const code = await main(["--provider", "./fixtures/fake-provider.mjs", "--json", "--image", "alpine:3.20"], { stdout: out, cwd: HERE, cases });
	assert.equal(code, 1);
	const report = JSON.parse(out.text());
	assert.deepEqual(Object.keys(report).sort(), ["cleanup", "computers", "core", "daemonMode", "daemons", "image", "kind", "provider", "providerVersion", "results", "undeclared"]);
	assert.deepEqual(report.computers, { peak: 1 }, "the run's one computer, and no cap");
	assert.deepEqual([report.kind, report.daemonMode, report.daemons], ["linux", "pid1", [{ computer: report.daemons[0]?.computer, role: "shared", version: "1.0.0", os: "linux", arch: "amd64" }]]);
	assert.match(report.daemons[0].computer, /./);
	assert.equal(report.provider, "fake-module");
	assert.equal(report.image, "alpine:3.20");
	assert.equal(report.core, "fail");
	assert.deepEqual(report.results[1], { id: "exec.argv", level: "core", group: "exec", status: "fail", reason: "one and two: expected 2, got 1" });
});

test("the CLI exits 2 on a usage error, and says what is wrong", async () => {
	for (const [argv, words] of [
		[[], /--provider is required/],
		[["--provider"], /--provider needs a value/],
		[["--provider", "docker", "--frobnicate"], /unknown option --frobnicate/],
		[["--provider", "./fixtures/missing.mjs"], /cannot load the provider module .*missing\.mjs/],
		[["--provider", "./fixtures/no-factory.mjs"], /does not export createProvider\(\)/],
		[["--provider", "Docker"], /unknown computer provider "Docker": the registry holds docker/],
		[["--provider", "./fixtures/fake-provider.mjs", "--only", "exec,network"], /--only: network is neither a group .* nor a case id/],
		[["--provider", "./fixtures/fake-provider.mjs", "--concurrency", "0"], /--concurrency: "0" is not a whole number of computers, 1 or more/],
		[["--provider", "./fixtures/fake-provider.mjs", "--concurrency", "two"], /--concurrency: "two" is not a whole number of computers, 1 or more/],
		[["--provider", "./fixtures/fake-provider.mjs", "--run"], /--run needs a value/],
		[["--provider", "./fixtures/fake-provider.mjs", "--run", "ABC"], /--run: "ABC" is not a run id the live sweep's --before mints \(12 hex characters\)/],
		[["--provider", "e2b", "--exec-stream", "--machine", "m", "--run", "0123456789ab"], /--exec-stream runs alone: drop --run/],
	]) {
		const err = sink();
		const code = await main(argv, { stdout: sink(), stderr: err, cwd: HERE, cases: [pass("exec.argv")] });
		assert.equal(code, 2, `${argv.join(" ")}: ${err.text()}`);
		assert.match(err.text(), words, argv.join(" "));
		assert.match(err.text(), /usage: pnpm --filter @parcha\/agentrun-computer run conformance/);
	}
});

test("--concurrency N caps the computers alive at once: a vendor that keeps two passes at 2 and fails at the default, at 1 the case that needs two skips and Core is partial, and the report says the peak", async () => {
	// The run's computer, then a case that makes two of its own at once, then the run's computer again.
	const cases = [pass("health.ping"), pass("provider.two", { computer: "none", run: async (t) => void (await Promise.all([t.create(), t.create()])) }), pass("exec.after")];
	const run = async (...argv) => {
		const out = sink();
		const code = await main(["--provider", "./fixtures/capped-provider.mjs", ...argv], { stdout: out, cwd: HERE, cases });
		return { code, text: out.text() };
	};
	const open = await run();
	assert.equal(open.code, 1, open.text);
	assert.match(open.text, /✗ provider\.two: create failed \(limit\): the plan keeps two computers at once/);
	assert.match(open.text, /^computers alive at once: 3 at most$/m, "the run's computer and the case's two");
	// At 2 the run's computer, idle while the case runs, is deleted to make room, and made again for the case after.
	const two = await run("--concurrency", "2");
	assert.equal(two.code, 0, two.text);
	assert.match(two.text, /^computers alive at once: 2 at most \(--concurrency 2\)$/m);
	// At 1 every case runs alone, and a case that needs two at once skips in words as a single-device provider's, with no
	// create past the cap: Core is partial, never a pass, and the run exits 3.
	const one = await run("--concurrency=1");
	assert.equal(one.code, 3, one.text);
	assert.match(one.text, /^ {2}- provider\.two: single-device provider: this case needs more than 1 computer alive at once, and the run holds 1$/m);
	assert.match(one.text, /^computers alive at once: 1 at most \(--concurrency 1\)$/m);
	assert.match(one.text, /core PARTIAL 2\/3/);
	// At 2 with a case that needs three, the skip says the cap and nothing of a single device.
	const three = [pass("health.ping"), pass("provider.three", { computer: "none", run: async (t) => void (await Promise.all([t.create(), t.create(), t.create()])) })];
	const out = sink();
	assert.equal(await main(["--provider", "./fixtures/capped-provider.mjs", "--concurrency", "2", "--json"], { stdout: out, cwd: HERE, cases: three }), 3);
	const skipped = JSON.parse(out.text()).results.find((r) => r.id === "provider.three");
	assert.deepEqual(skipped, { id: "provider.three", level: "core", group: "provider", status: "skip", reason: "this case needs more than 2 computers alive at once, and the run holds 2", capped: 2 });
});

test("--concurrency 1: retries of one request share its computer's room, and a computer whose delete failed is never counted gone", async () => {
	const cases = [
		pass("health.ping"),
		pass("provider.retried", {
			computer: "none",
			run: async (t) => {
				const spec = t.spec();
				const [first, early] = await Promise.all([t.attempt(spec, t.provider, "retried"), t.attempt(spec, t.provider, "retried")]);
				const late = await t.attempt(spec, t.provider, "retried");
				assert.deepEqual([first, early, late].map((created) => created.ok && created.value.name), Array(3).fill(first.ok && first.value.name));
			},
		}),
		pass("provider.stuck", { computer: "none", run: async (t) => void (await t.create({ labels: { stuck: "1" } })) }),
		pass("provider.after", { computer: "none", run: async (t) => void (await t.create()) }),
		pass("exec.after"),
	];
	const out = sink();
	const code = await main(["--provider", "./fixtures/retried-provider.mjs", "--concurrency", "1"], { stdout: out, cwd: HERE, cases });
	const text = out.text();
	assert.equal(code, 1, text);
	assert.doesNotMatch(text, /✗ provider\.(retried|stuck)/);
	assert.match(text, /core FAIL 3\/5/);
	// The stuck computer may still be there: no case makes another past it.
	assert.match(text, /✗ provider\.after: --concurrency 1 is full: 1 of the run's computers could not be deleted, so no other is made/);
	assert.match(text, /✗ exec\.after: .*--concurrency 1 is full: 1 of the run's computers could not be deleted, so no other is made/);
	assert.match(text, /^computers alive at once: 1 at most \(--concurrency 1\)$/m);
});

test("--concurrency 1: health.no-key-in-errors still asks create with the planted key, which uses no room, and fails on a leak", async () => {
	const secret = "agentrun-planted-0123456789abcdef01234567";
	const fake = fakeComputers();
	const leaky = fakeComputers();
	let asked = 0;
	leaky.provider.create = async () => (asked++, { ok: false, error: { code: "auth", message: `bad key ${secret}` } });
	const report = await runConformance(fake.provider, {
		image: IMAGE,
		cases: conformanceCases.filter((c) => c.id === "health.no-key-in-errors"),
		planted: async () => ({ provider: leaky.provider, secrets: [secret] }),
		concurrency: 1,
	});
	const result = report.results.find((one) => one.id === "health.no-key-in-errors");
	assert.equal(asked, 1, "the planted create reached the provider");
	assert.equal(result.status, "fail", JSON.stringify(result));
	assert.match(result.reason, /create: what the provider answered holds none of a planted secret/);
	assert.equal(report.computers.peak, 1);
});

test("the CLI as a process: a usage error exits 2; a provider that cannot make a computer fails Core and exits 1", async () => {
	const run = (args) =>
		new Promise((resolve) => {
			execFile(process.execPath, [CLI, ...args], { cwd: HERE, env: { ...process.env, INIT_CWD: HERE } }, (error, stdout, stderr) =>
				resolve({ code: error ? error.code : 0, stdout, stderr }),
			);
		});
	const usage = await run(["--frobnicate"]);
	assert.equal(usage.code, 2, usage.stderr);
	const broken = await run(["--provider", "./fixtures/broken-provider.mjs", "--only", "health"]);
	assert.equal(broken.code, 1, broken.stderr);
	assert.match(broken.stdout, /computer conformance · broken · linux, daemon pid1 · no daemon reached/);
	assert.match(broken.stdout, /✗ health\.hello: no computer: create was refused: no capacity in this region/);
	assert.match(broken.stdout, /core FAIL 0\/\d+/);
});

test("each case of the suite is data: a unique id in its group, a level, and needs the runner knows", () => {
	assert.ok(conformanceCases.length >= 40, `${conformanceCases.length} cases`);
	const ids = new Set();
	for (const c of conformanceCases) {
		assert.ok(GROUPS.includes(c.group), `${c.id}: group ${c.group}`);
		assert.ok(c.id.startsWith(`${c.group}.`), c.id);
		assert.ok(!ids.has(c.id), `${c.id} twice`);
		ids.add(c.id);
		assert.ok(c.level === "core" || c.level === "full", `${c.id}: level ${c.level}`);
		for (const need of c.needs) assert.ok(CAPABILITIES.includes(need), `${c.id} needs ${need}`);
		// A Core case needs only what some kind or daemon mode may require: groups, network none and a child daemon's
		// vendor-agent, never an optional provider method; or a secret the provider takes (secrets), for the no-key case.
		if (c.level === "core") assert.ok(c.needs.every((need) => [...PROTOCOL_GROUPS, "network:none", "vendor-agent", "secrets"].includes(need)), `${c.id}: a Core case needs only groups, network:none, vendor-agent and secrets`);
		assert.equal(typeof c.run, "function");
	}
	// lifetime's one case is Full: extend is optional for every kind. So is every mount case, until the cutover decides.
	for (const group of GROUPS.filter((g) => !OPTIONAL_GROUPS.includes(g))) assert.ok(conformanceCases.some((c) => c.group === group && c.level === "core"), `a Core case in ${group}`);
	for (const group of OPTIONAL_GROUPS) {
		assert.ok(conformanceCases.some((c) => c.group === group), `a case in ${group}`);
		assert.deepEqual(conformanceCases.filter((c) => c.group === group && c.level !== "full").map((c) => c.id), [], `every ${group} case is Full`);
	}
});

const byId = (...ids) => conformanceCases.filter((c) => ids.includes(c.id));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** The run's report, or a failure in words when it has not ended within 10 s. */
async function ends(run) {
	let timer;
	const late = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("the run did not end within 10 s")), 10_000)));
	try {
		return await Promise.race([run, late]);
	} finally {
		clearTimeout(timer);
	}
}

test("a provider whose create never answers gives a failed report in bounded time", async () => {
	const fake = fakeComputers({ createHangs: true });
	const report = await ends(
		runConformance(fake.provider, {
			image: IMAGE,
			caseTimeoutMs: 300,
			cleanupTimeoutMs: 300,
			cases: [pass("health.ping"), pass("exec.argv", { needs: ["exec"] })],
		}),
	);
	assert.deepEqual(statuses(report), { "health.ping": "fail", "exec.argv": "fail" });
	assert.match(reasons(report)["health.ping"], /no computer: create did not answer within 0\.3 s/);
	assert.equal(report.core, "fail");
});

test("a provider whose release never answers gives a failed report naming it, and the run ends", async () => {
	const fake = fakeComputers({ releaseHangs: true });
	const report = await ends(runConformance(fake.provider, { image: IMAGE, caseTimeoutMs: 300, cleanupTimeoutMs: 300, cases: [pass("health.ping")] }));
	assert.equal(statuses(report)["health.ping"], "pass");
	assert.ok(report.cleanup.errors.some((error) => /release fake-1 did not answer within 0\.3 s/.test(error)), JSON.stringify(report.cleanup.errors));
	assert.deepEqual(report.cleanup.left, ["fake-1"]);
	assert.equal(report.core, "fail");
});

test("a computer whose create answers after its case ended is deleted, and the report names it", async () => {
	const fake = fakeComputers({ createDelays: [0, 600] });
	const report = await runConformance(fake.provider, {
		image: IMAGE,
		caseTimeoutMs: 300,
		cleanupTimeoutMs: 5000,
		cases: [pass("provider.slow", { run: async (t) => void (await t.create()) })],
	});
	assert.match(reasons(report)["provider.slow"], /did not finish within 0\.3 s/);
	await sleep(800);
	assert.deepEqual(fake.alive(), [], "the late computer was deleted");
	assert.deepEqual(report.cleanup.late, ["fake-2"]);
});

test("Core needs network none: a provider that offers only open fails Core in words, and nothing is made wider", async () => {
	const fake = fakeComputers({ network: ["open"] });
	const report = await runConformance(fake.provider, {
		image: IMAGE,
		cases: [pass("health.ping"), ...byId("drift.network")],
	});
	assert.deepEqual(statuses(report), { "health.ping": "fail", "drift.network": "fail" });
	assert.match(reasons(report)["health.ping"], /create was refused: network none is not offered/);
	assert.equal(reasons(report)["drift.network"], "a linux computer with daemon pid1 must declare network:none: the provider does not declare network:none");
	assert.deepEqual(fake.made, [], "no computer was made with a wider network");
	assert.equal(report.core, "fail");
});

test("exec.user passes for a computer whose own user is already 65534 (nobody)", async () => {
	const fake = fakeComputers({ uid: 65534, users: { nobody: 65534 } });
	const report = await runConformance(fake.provider, { image: IMAGE, cases: byId("exec.user") });
	assert.equal(statuses(report)["exec.user"], "pass", reasons(report)["exec.user"]);
});

test("drift.version deletes the drifted computer even when connect throws", async () => {
	const fake = fakeComputers();
	const other = fakeComputers({ connectThrows: "the socket closed" });
	const report = await runConformance(fake.provider, { image: IMAGE, cases: byId("drift.version"), drifted: () => other.provider });
	assert.equal(statuses(report)["drift.version"], "fail");
	assert.match(reasons(report)["drift.version"], /the socket closed/);
	assert.deepEqual(other.alive(), [], "the drifted computer was deleted");
});

test("exec.user-uid fails a computer whose requested user has capabilities", async () => {
	const granting = fakeComputers({ user: ["uid"], capsForUser: true });
	const report = await runConformance(granting.provider, { image: IMAGE, cases: byId("exec.user-uid") });
	assert.equal(statuses(report)["exec.user-uid"], "fail");
	assert.match(reasons(report)["exec.user-uid"], /CapEff in \/proc\/self\/status: no capabilities/);
	const clean = fakeComputers({ user: ["uid"] });
	assert.equal(statuses(await runConformance(clean.provider, { image: IMAGE, cases: byId("exec.user-uid") }))["exec.user-uid"], "pass");
});

/** One thing a computer may leave its programs that the exec cases refuse: a set that is not empty, no_new_privs unset, or a set not reported. */
const LEFT_OVER = [
	["CapEff", "0000000000000400"],
	["CapPrm", "0000000000000400"],
	["CapInh", "0000000000000400"],
	["CapBnd", "000001ffffffffff"],
	["CapAmb", "0000000000000400"],
	["NoNewPrivs", "0"],
	["CapAmb", undefined],
	["NoNewPrivs", undefined],
];

for (const [id, user, uses] of [
	["exec.unprivileged", undefined, "status"],
	["exec.root-on-request", "root", "statusForUser"],
	["exec.user-uid", "uid", "statusForUser"],
]) {
	test(`${id} requires every capability set empty and no_new_privs set, and fails a computer that leaves any one`, async () => {
		const options = user === undefined ? {} : { user: [user] };
		for (const [field, value] of LEFT_OVER) {
			const fake = fakeComputers({ ...options, [uses]: { [field]: value } });
			const report = await runConformance(fake.provider, { image: IMAGE, cases: byId(id) });
			assert.equal(statuses(report)[id], "fail", `${id} with ${field} ${value ?? "not reported"}`);
			assert.match(reasons(report)[id], new RegExp(`^${field} in /proc/self/status`), `${id} with ${field} ${value ?? "not reported"}`);
		}
		const clean = fakeComputers(options);
		const report = await runConformance(clean.provider, { image: IMAGE, cases: byId(id) });
		assert.equal(statuses(report)[id], "pass", reasons(report)[id]);
	});
}

test("a files case that makes a directory needs exec too: a linux computer with files and no exec fails it in words", async () => {
	const fake = fakeComputers({ groups: ["files"] });
	const report = await runConformance(fake.provider, { image: IMAGE, cases: conformanceCases.filter((c) => c.group === "files") });
	for (const result of report.results.filter((r) => r.id !== "files.relative-path")) {
		const reason = "a linux computer with daemon pid1 must declare exec: the provider does not declare exec";
		assert.deepEqual([result.id, result.status, result.reason], [result.id, "fail", reason]);
	}
});

test("a create or connect that rejects fails its case, and no rejection goes unhandled", async () => {
	const unhandled = [];
	const listen = (reason) => unhandled.push(reason);
	process.on("unhandledRejection", listen);
	try {
		const rejecting = fakeComputers({ createRejects: "the vendor API is down" });
		const report = await runConformance(rejecting.provider, {
			image: IMAGE,
			cases: [pass("provider.rejects", { computer: "none", run: async (t) => void (await t.create()) }), pass("provider.after", { computer: "none" })],
		});
		assert.deepEqual(statuses(report), { "provider.rejects": "fail", "provider.after": "pass" });
		assert.match(reasons(report)["provider.rejects"], /the vendor API is down/);
		const throwing = fakeComputers({ connectThrows: "the socket closed" });
		const connected = await runConformance(throwing.provider, {
			image: IMAGE,
			cases: [pass("provider.connects", { computer: "none", run: async (t) => void (await t.connect(await t.create())) })],
		});
		assert.match(reasons(connected)["provider.connects"], /the socket closed/);
		await sleep(50);
	} finally {
		process.off("unhandledRejection", listen);
	}
	assert.deepEqual(unhandled.map(String), [], "no unhandled rejection");
});

test("the CLI's main resolves only once its report is written out", async () => {
	const events = [];
	const slow = {
		write: (chunk, done) => {
			setTimeout(() => {
				events.push("written");
				done?.();
			}, 200);
			return false;
		},
	};
	const finished = main(["--provider", "./fixtures/fake-provider.mjs", "--json"], { stdout: slow, cwd: HERE, cases: [pass("health.ping")] }).then((code) => {
		events.push("resolved");
		return code;
	});
	assert.equal(await finished, 0);
	assert.deepEqual(events, ["written", "resolved"]);
});

test("the CLI as a process prints a report of more than 1 MiB whole through a pipe", async () => {
	const { code, stdout, stderr } = await new Promise((resolve) => {
		execFile(
			process.execPath,
			[CLI, "--provider", "./fixtures/big-report-provider.mjs", "--only", "health", "--json"],
			{ cwd: HERE, env: { ...process.env, INIT_CWD: HERE }, maxBuffer: 64 * 1024 * 1024 },
			(error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }),
		);
	});
	assert.equal(code, 1, stderr);
	assert.ok(stdout.length > 1024 * 1024, `${stdout.length} bytes`);
	const report = JSON.parse(stdout);
	assert.equal(report.results.length, 7);
	// Every case that needs the computer fails on the refused create, at length. health.no-key-in-errors is skipped before
	// it: the fixture takes no secret.
	const failed = report.results.filter((result) => result.status === "fail");
	assert.equal(failed.length, 6);
	for (const result of failed) assert.ok(result.reason.length > 512 * 1024, result.id);
	assert.deepEqual(report.results.filter((result) => result.status === "skip").map((result) => result.id), ["health.no-key-in-errors"]);
});

test("provider.check-refuses deletes a computer that create made though check refused its spec, and fails", async () => {
	const fake = fakeComputers({ createIgnoresCheck: true, lifetime: "vendor" });
	const report = await runConformance(fake.provider, { image: IMAGE, cases: byId("provider.check-refuses") });
	assert.equal(statuses(report)["provider.check-refuses"], "fail");
	assert.match(reasons(report)["provider.check-refuses"], /expected an error \(refused\), got ok/);
	assert.deepEqual(fake.alive(), [], "the computer the wrong create made was deleted");
});

test("process.list passes a daemon whose pages hold one process each", async () => {
	const fake = fakeComputers({ listPage: 1 });
	const report = await runConformance(fake.provider, { image: IMAGE, cases: byId("process.list") });
	assert.equal(statuses(report)["process.list"], "pass", reasons(report)["process.list"]);
});

const asked = (fake) => fake.calls.filter(([kind]) => kind === "network").map(([, name, policy]) => [name, policy]);

test("provider.network-change never asks a Core computer for a network the provider declares: a provider that switches keeps it on none", async () => {
	const fake = fakeComputers({ network: ["none", "open"], networkSwitches: true });
	const report = await runConformance(fake.provider, { image: IMAGE, cases: byId("provider.network-change") });
	assert.equal(statuses(report)["provider.network-change"], "pass", reasons(report)["provider.network-change"]);
	const policies = asked(fake).map(([, policy]) => policy);
	assert.ok(!policies.includes("open"), `Core asked for network open: ${JSON.stringify(policies)}`);
	assert.deepEqual(policies, ["none", { allow: ["example.com"] }], "none, which it has, then only what the provider does not declare");
	const lying = fakeComputers({ network: ["none"], networkSwitches: true });
	lying.provider.network = async (ref, policy) => {
		if (policy !== undefined) lying.calls.push(["network", ref.name, policy]);
		return { ok: true, value: policy ?? "none" };
	};
	const applied = await runConformance(lying.provider, { image: IMAGE, cases: byId("provider.network-change") });
	assert.equal(statuses(applied)["provider.network-change"], "fail");
	assert.match(reasons(applied)["provider.network-change"], /expected an error \(refused\)/);
});

test("provider.network-switch (Full, network:open) applies or refuses a change truthfully, on a computer of its own", async () => {
	const switchCase = conformanceCases.find((c) => c.id === "provider.network-switch");
	assert.ok(switchCase, "a provider.network-switch case");
	assert.equal(switchCase.level, "full");
	assert.deepEqual(switchCase.needs, ["network:open"]);
	const fake = fakeComputers({ network: ["none", "open"], networkSwitches: true });
	const report = await runConformance(fake.provider, { image: IMAGE, cases: [pass("health.ping"), ...byId("provider.network-change", "provider.network-switch")] });
	assert.deepEqual(statuses(report), { "health.ping": "pass", "provider.network-change": "pass", "provider.network-switch": "pass" }, JSON.stringify(reasons(report)));
	const shared = fake.made[0].name;
	const opened = asked(fake).filter(([, policy]) => policy === "open");
	assert.ok(opened.length > 0, "the Full case asked for network open");
	assert.ok(opened.every(([name]) => name !== shared), `the run's shared computer ${shared} was asked for open: ${JSON.stringify(opened)}`);
	assert.deepEqual(fake.alive(), []);
	const fixed = fakeComputers({ network: ["none", "open"] });
	const refused = await runConformance(fixed.provider, { image: IMAGE, cases: byId("provider.network-switch") });
	assert.equal(statuses(refused)["provider.network-switch"], "pass", "a provider whose network is fixed at create refuses truthfully");
	const lying = fakeComputers({ network: ["none", "open"] });
	lying.provider.network = async (_ref, policy) => ({ ok: true, value: policy ?? "none" });
	const lied = await runConformance(lying.provider, { image: IMAGE, cases: byId("provider.network-switch") });
	assert.equal(statuses(lied)["provider.network-switch"], "fail");
	assert.match(reasons(lied)["provider.network-switch"], /read back after it/);
	const closed = await runConformance(fakeComputers().provider, { image: IMAGE, cases: byId("provider.network-switch") });
	assert.equal(reasons(closed)["provider.network-switch"], "the provider does not declare network:open");
});

test("a docker CLI that never answers `docker version` fails the docker run in bounded time, naming the call", { timeout: 180_000 }, async () => {
	const dir = mkdtempSync(join(tmpdir(), "computer-hung-docker-"));
	try {
		writeFileSync(join(dir, "docker"), "#!/bin/sh\nexec sleep 600\n");
		chmodSync(join(dir, "docker"), 0o755);
		const script = `import { main } from ${JSON.stringify(pathToFileURL(CLI).href)};
process.exitCode = await main(["--provider", "docker"], { providerOptions: { timeoutMs: 500 } });`;
		const { code, signal, stderr } = await new Promise((resolve) => {
			execFile(
				process.execPath,
				["--input-type=module", "-e", script],
				{ cwd: HERE, env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, timeout: 90_000, killSignal: "SIGKILL" },
				(error, _stdout, stderr) => resolve({ code: error ? error.code : 0, signal: error?.signal ?? null, stderr }),
			);
		});
		assert.equal(signal, null, "the run ended by itself, not killed by this test");
		assert.equal(code, 1, stderr);
		assert.match(stderr, /docker version did not answer within 0\.5 s/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a create that answers after its case ended, from provider.check-refuses or drift.version, is released and named in cleanup.late", async () => {
	const fake = fakeComputers({ createIgnoresCheck: true, lifetime: "vendor", createDelays: [600] });
	const report = await runConformance(fake.provider, { image: IMAGE, caseTimeoutMs: 300, cleanupTimeoutMs: 10_000, cases: byId("provider.check-refuses") });
	assert.match(reasons(report)["provider.check-refuses"], /did not finish within 0\.3 s/);
	assert.deepEqual(report.cleanup.late, ["fake-1"], "the late computer is in the report the run returned");
	assert.deepEqual(fake.alive(), [], "and deleted before the run returned");
	assert.ok(fake.calls.some(([kind, name, how]) => kind === "release" && name === "fake-1" && how === "delete"));

	const own = fakeComputers({ lifetime: "vendor" });
	const other = fakeComputers({ version: "0.9.0", lifetime: "vendor", createDelays: [600] });
	const drift = { ...byId("drift.version")[0], timeoutMs: 300 };
	const drifted = await runConformance(own.provider, { image: IMAGE, cleanupTimeoutMs: 10_000, cases: [drift], drifted: () => other.provider });
	assert.match(reasons(drifted)["drift.version"], /did not finish within 0\.3 s/);
	assert.deepEqual(drifted.cleanup.late, ["fake-1"]);
	assert.deepEqual(other.alive(), [], "the drifted provider's late computer was deleted through it");
});

test("--only that leaves Core cases out reports core partial, names them, prints no PASS, and the CLI exits 3", async () => {
	const { provider } = fakeComputers();
	const cases = [pass("health.ping"), pass("exec.argv"), pass("files.read"), pass("provider.open", { level: "full", needs: ["network:open"] })];
	const report = await runConformance(provider, { image: IMAGE, cases, only: ["health"] });
	assert.equal(report.core, "partial");
	assert.deepEqual(report.coreNotRun, ["exec.argv", "files.read"]);
	const text = formatReport(report);
	assert.doesNotMatch(text, /PASS/);
	assert.match(text, /^core not run +exec\.argv files\.read$/m);
	assert.equal(text.trimEnd().split("\n").at(-1), "core PARTIAL 1/1 · 2 Core cases not run · full: none run · only health");

	const failingCases = [pass("health.ping", { run: async (t) => t.equal(1, 2, "one and two") }), pass("exec.argv")];
	const failing = await runConformance(provider, { image: IMAGE, cases: failingCases, only: ["health"] });
	assert.equal(failing.core, "fail");
	const fullFails = await runConformance(provider, { image: IMAGE, cases: [...cases, pass("health.open", { level: "full", run: async (t) => t.equal(1, 2, "one and two") })], only: ["health"] });
	assert.equal(fullFails.core, "fail", "a subset passes only when every case it ran passed");
	const whole = await runConformance(provider, { image: IMAGE, cases, only: ["health", "exec", "files"] });
	assert.equal(whole.core, "pass", "an --only that runs every Core case can pass Core");
	assert.deepEqual(whole.coreNotRun, []);

	const out = sink();
	assert.equal(await main(["--provider", "./fixtures/fake-provider.mjs", "--only", "health"], { stdout: out, cwd: HERE, cases }), 3);
	assert.doesNotMatch(out.text(), /PASS/);
	const json = sink();
	assert.equal(await main(["--provider", "./fixtures/fake-provider.mjs", "--only", "health", "--json"], { stdout: json, cwd: HERE, cases }), 3);
	assert.equal(JSON.parse(json.text()).core, "partial");
	assert.equal(await main(["--provider", "./fixtures/fake-provider.mjs", "--only", "health"], { stdout: sink(), cwd: HERE, cases: failingCases }), 1);
	assert.equal(await main(["--provider", "./fixtures/fake-provider.mjs", "--only", "health,exec,files"], { stdout: sink(), cwd: HERE, cases }), 0);
});

test("provider.attach checks the spec attach reads back: the network and image create asked for, and a non-root user", async () => {
	const good = await runConformance(fakeComputers().provider, { image: IMAGE, cases: byId("provider.attach") });
	assert.equal(statuses(good)["provider.attach"], "pass", reasons(good)["provider.attach"]);
	for (const [attachSpec, words] of [
		[null, /attach by id reports the spec it read back/],
		[{ user: "0:0" }, /user 0:0, root/],
		[{ network: "open" }, /the network it reports: expected "none", got "open"/],
		[{ image: "alpine:3.20" }, /the image it reports/],
		[{ user: "nobody" }, /the user it reports, as uid:gid/],
	]) {
		const report = await runConformance(fakeComputers({ attachSpec }).provider, { image: IMAGE, cases: byId("provider.attach") });
		assert.equal(statuses(report)["provider.attach"], "fail", JSON.stringify(attachSpec));
		assert.match(reasons(report)["provider.attach"], words, JSON.stringify(attachSpec));
	}
});

test("provider.stop holds a provider to the release it declares: stop kept, stop that deletes, or no stop at all", async () => {
	const run = async (options) => {
		const report = await runConformance(fakeComputers(options).provider, { image: IMAGE, cases: byId("provider.stop") });
		return { status: statuses(report)["provider.stop"], reason: reasons(report)["provider.stop"] ?? "" };
	};
	for (const [what, options] of [
		["a kept stop, declared", {}],
		["a stop that deletes, declared with stopDeletes", { declaresStopDeletes: true, stopDeletes: true }],
		["no stop, declared by a release of delete alone, and refused in words", { release: ["delete"] }],
	]) {
		const { status, reason } = await run(options);
		assert.equal(status, "pass", `${what}: ${reason}`);
	}
	for (const [what, options, words] of [
		["stopDeletes declared, and the stop leaves the computer running", { declaresStopDeletes: true, stopIgnored: true }, /stopDeletes\): listed after it: expected \[\], got \["fake-1"\]/],
		["stopDeletes declared, and the stop keeps the computer, stopped", { declaresStopDeletes: true }, /listed after it/],
		["a kept stop declared, and the stop deletes", { declaresStopDeletes: false, stopDeletes: true }, /a stopped computer is listed, stopped: expected \[\["fake-1","stopped"\]\], got \[\]/],
		["a kept stop declared by default, and the stop deletes", { stopDeletes: true }, /a stopped computer is listed, stopped/],
		["a kept stop declared, and the stop does nothing", { stopIgnored: true }, /got \[\["fake-1","running"\]\]/],
		["no stop declared, and the stop stops", { release: ["delete"], stopAnyway: true }, /release stop, which the provider does not declare/],
	]) {
		const { status, reason } = await run(options);
		assert.equal(status, "fail", what);
		assert.match(reason, words, what);
	}
});

test("provider.janitor needs release:stop and a provider that keeps a stopped computer, and skips in words otherwise", async () => {
	for (const [options, reason] of [
		[{ release: ["delete"] }, "the provider does not declare release:stop"],
		[{ declaresStopDeletes: true, stopDeletes: true }, "the provider declares stopDeletes: a stop ends in deletion, so it keeps no stopped computer for the janitor to sweep"],
	]) {
		const report = await runConformance(fakeComputers(options).provider, { image: IMAGE, cases: byId("provider.janitor") });
		assert.equal(statuses(report)["provider.janitor"], "skip", JSON.stringify(options));
		assert.equal(reasons(report)["provider.janitor"], reason, JSON.stringify(options));
	}
	const kept = await runConformance(fakeComputers().provider, { image: IMAGE, cases: byId("provider.janitor") });
	assert.equal(statuses(kept)["provider.janitor"], "pass", reasons(kept)["provider.janitor"]);
});

test("provider.network-switch-allow (Full, network:allow) checks an allowlist change on a provider that declares none and allow, not open", async () => {
	const allowCase = conformanceCases.find((c) => c.id === "provider.network-switch-allow");
	assert.ok(allowCase, "a provider.network-switch-allow case");
	assert.equal(allowCase.level, "full");
	assert.deepEqual(allowCase.needs, ["network:allow"]);
	const fake = fakeComputers({ network: ["none", "allow"], networkSwitches: true });
	const cases = [pass("health.ping"), ...byId("provider.network-switch", "provider.network-switch-allow")];
	const report = await runConformance(fake.provider, { image: IMAGE, cases });
	assert.deepEqual(statuses(report), { "health.ping": "pass", "provider.network-switch": "skip", "provider.network-switch-allow": "pass" }, JSON.stringify(reasons(report)));
	const shared = fake.made[0].name;
	const allowed = asked(fake).filter(([, policy]) => typeof policy === "object");
	assert.ok(allowed.length > 0, "the Full case asked for the allowlist");
	assert.ok(allowed.every(([name]) => name !== shared), `the run's shared computer ${shared} was asked for the allowlist: ${JSON.stringify(allowed)}`);
	assert.deepEqual(fake.alive(), []);
	const fixed = await runConformance(fakeComputers({ network: ["none", "allow"] }).provider, { image: IMAGE, cases: byId("provider.network-switch-allow") });
	assert.equal(statuses(fixed)["provider.network-switch-allow"], "pass", "a provider whose network is fixed at create refuses truthfully");
	const lying = fakeComputers({ network: ["none", "allow"] });
	lying.provider.network = async (_ref, policy) => ({ ok: true, value: policy ?? "none" });
	const lied = await runConformance(lying.provider, { image: IMAGE, cases: byId("provider.network-switch-allow") });
	assert.equal(statuses(lied)["provider.network-switch-allow"], "fail");
	assert.match(reasons(lied)["provider.network-switch-allow"], /read back after it/);
});

test("a create still pending when the cleanup bound runs out is named in cleanup.errors, and Core fails", async () => {
	const fake = fakeComputers({ createHangs: true, lifetime: "vendor" });
	const report = await ends(
		runConformance(fake.provider, {
			image: IMAGE,
			caseTimeoutMs: 300,
			cleanupTimeoutMs: 300,
			cases: [pass("provider.leaves", { computer: "none", run: async (t) => void t.attempt(t.spec()) })],
		}),
	);
	assert.equal(statuses(report)["provider.leaves"], "pass");
	assert.ok(report.cleanup.errors.some((error) => /create \(provider\.leaves\) did not settle within 0\.3 s/.test(error)), JSON.stringify(report.cleanup.errors));
	assert.equal(report.core, "fail", "a run whose cleanup is incomplete is not a Core pass");
	assert.match(formatReport(report), /cleanup ✗ could not show nothing was left/);
});

test("provider.stop (Core) passes a provider that does not declare stop and refuses it in words, the computer still running and listed", async () => {
	const fake = fakeComputers({ release: ["delete"] });
	const report = await runConformance(fake.provider, { image: IMAGE, cases: byId("provider.stop") });
	assert.deepEqual(statuses(report), { "provider.stop": "pass" }, JSON.stringify(report.results));
	assert.equal(report.core, "pass");
	assert.ok(fake.calls.some(([call, , how]) => call === "release" && how === "stop"), "the case asked for stop");
	assert.deepEqual(fake.alive(), [], "the computer was deleted after");
});

test("provider.stop (Core) fails a provider that does not declare stop yet stops the computer", async () => {
	const fake = fakeComputers({ release: ["delete"], stopAnyway: true });
	const report = await runConformance(fake.provider, { image: IMAGE, cases: byId("provider.stop") });
	assert.equal(statuses(report)["provider.stop"], "fail");
	assert.match(reasons(report)["provider.stop"], /stop/);
	assert.equal(report.core, "fail");
});

test("provider.stop (Core) fails a provider that declares stop but deletes the computer", async () => {
	const fake = fakeComputers({ stopDeletes: true });
	const report = await runConformance(fake.provider, { image: IMAGE, cases: byId("provider.stop") });
	assert.equal(statuses(report)["provider.stop"], "fail");
	assert.match(reasons(report)["provider.stop"], /stopped/);
	assert.equal(report.core, "fail");
});

test("provider.stop (Core) passes a provider that declares stop and lists the computer stopped", async () => {
	const fake = fakeComputers();
	const report = await runConformance(fake.provider, { image: IMAGE, cases: byId("provider.stop") });
	assert.deepEqual(statuses(report), { "provider.stop": "pass" }, JSON.stringify(report.results));
});

const PERSISTENCE_CASES = ["provider.owner", "provider.detach", "provider.persistence"];

test("a provider with no persistence passes provider.owner and provider.detach (Core), refusing both in words; provider.persistence skips", async () => {
	const fake = fakeComputers();
	const report = await runConformance(fake.provider, { image: IMAGE, cases: byId(...PERSISTENCE_CASES) });
	assert.deepEqual(statuses(report), { "provider.owner": "pass", "provider.detach": "pass", "provider.persistence": "skip" }, JSON.stringify(report.results));
	assert.equal(reasons(report)["provider.persistence"], "the provider does not declare persistence: it keeps no computer for an agent");
	assert.deepEqual(report.undeclared, ["persistence"]);
	assert.equal(report.core, "pass");
	assert.ok(fake.calls.some(([call, , how]) => call === "release" && how === "detach"), "the case asked for detach");
	assert.deepEqual(fake.alive(), [], "every computer was deleted after");
});

test("provider.owner (Core) fails a provider with no persistence whose check takes an owner", async () => {
	const fake = fakeComputers();
	const check = fake.provider.check;
	fake.provider.check = (spec) => check(spec).filter((refusal) => refusal.field !== "owner");
	const report = await runConformance(fake.provider, { image: IMAGE, cases: byId("provider.owner") });
	assert.equal(statuses(report)["provider.owner"], "fail");
	assert.match(reasons(report)["provider.owner"], /refuses owner in words/);
	assert.equal(report.core, "fail");
});

test("provider.detach (Core) fails a provider whose detach of a run's computer deletes it", async () => {
	const fake = fakeComputers();
	const release = fake.provider.release;
	fake.provider.release = (ref, how) => release(ref, how === "detach" ? "delete" : how);
	const report = await runConformance(fake.provider, { image: IMAGE, cases: byId("provider.detach") });
	assert.equal(statuses(report)["provider.detach"], "fail");
	assert.match(reasons(report)["provider.detach"], /release detach of a run's computer/);
	assert.equal(report.core, "fail");
});

for (const resume of [false, true]) {
	test(`a provider that declares persistence (resume ${resume}) passes provider.owner, provider.detach and provider.persistence, and deletes the agent's computer`, async () => {
		const fake = fakeComputers({ persistence: { keepsState: true, resume } });
		const report = await runConformance(fake.provider, { image: IMAGE, cases: byId(...PERSISTENCE_CASES) });
		assert.deepEqual(statuses(report), Object.fromEntries(PERSISTENCE_CASES.map((id) => [id, "pass"])), JSON.stringify(report.results));
		assert.equal(report.core, "pass");
		const owned = fake.made.filter(({ labels }) => labels["agentrun.owner"] !== undefined);
		assert.equal(owned.length, 1, "one agent's computer was made");
		assert.match(owned[0].labels["agentrun.owner"], /^agent:conformance-[0-9a-f]{12}$/);
		assert.deepEqual(fake.alive(), [], "every computer was deleted after");
	});
}

for (const [broken, words] of [
	["detach-deletes", /the agent's computer, listed after detach/],
	["forgets", /files\.read after the attach/],
	["no-fence", /attach under the claim at epoch 1, below 2/],
]) {
	test(`provider.persistence (Full) fails a provider whose persistence is broken: ${broken}`, async () => {
		const fake = fakeComputers({ persistence: { keepsState: true, resume: false }, brokenPersistence: broken });
		const report = await runConformance(fake.provider, { image: IMAGE, cases: byId("provider.persistence") });
		assert.equal(statuses(report)["provider.persistence"], "fail");
		assert.match(reasons(report)["provider.persistence"], words);
	});
}

test("provider.janitor (Full) needs release:stop: a janitor provider that does not declare stop skips it in words", async () => {
	const fake = fakeComputers({ release: ["delete"] });
	const report = await runConformance(fake.provider, { image: IMAGE, cases: byId("provider.janitor") });
	assert.deepEqual(statuses(report), { "provider.janitor": "skip" });
	assert.equal(reasons(report)["provider.janitor"], "the provider does not declare release:stop");
	assert.deepEqual(report.undeclared, ["release:stop"]);
});

test("files.list passes a daemon whose pages hold one entry each", async () => {
	for (const filesPage of [1, 100]) {
		const fake = fakeComputers({ filesPage });
		const report = await runConformance(fake.provider, { image: IMAGE, cases: byId("files.list") });
		assert.equal(statuses(report)["files.list"], "pass", `pages of ${filesPage}: ${reasons(report)["files.list"]}`);
	}
});

test("the provider cases compare a computer by its id and name, so a create that also returns notes still passes", async () => {
	const notes = ["network: none; accepted with no answer (no bytes came back): 1.1.1.1:443"];
	const report = await runConformance(fakeComputers({ notes }).provider, { image: IMAGE, cases: byId("provider.attach", "provider.list", "provider.janitor") });
	assert.deepEqual(statuses(report), { "provider.attach": "pass", "provider.list": "pass", "provider.janitor": "pass" }, JSON.stringify(reasons(report)));
});

test("the notes create returns are in the report, each naming its computer and its role, and the text report prints every one", async () => {
	const note = "network: none; accepted with no answer (no bytes came back): 1.1.1.1:443";
	const { provider, made } = fakeComputers({ notes: [note] });
	const report = await runConformance(provider, {
		image: IMAGE,
		cases: [pass("health.ping"), pass("provider.fresh", { computer: "none", run: async (t) => void (await t.create()) })],
	});
	assert.equal(report.core, "pass", JSON.stringify(reasons(report)));
	assert.equal(made.length, 2, "the run's computer and the case's");
	const named = made.map(({ name }, i) => ({ computer: name, role: i === 0 ? "shared" : "provider.fresh" }));
	assert.deepEqual(report.computerNotes, named.map((one) => ({ ...one, note })), "one entry per note, naming the computer that recorded it and its role");
	assert.deepEqual(JSON.parse(JSON.stringify(report)).computerNotes, report.computerNotes, "the same in --json's report object");
	const lines = formatReport(report).trimEnd().split("\n");
	for (const { computer, role } of named) assert.ok(lines.includes(`note ${computer} (${role}): ${note}`), `${computer}'s note in:\n${lines.join("\n")}`);
	assert.match(lines.at(-1), /^core PASS 2\/2/, "the verdict stays last");
	const quiet = await runConformance(fakeComputers().provider, { image: IMAGE, cases: [pass("health.ping")] });
	assert.equal(Object.hasOwn(quiet, "computerNotes"), false, "no notes, no field");
	assert.doesNotMatch(formatReport(quiet), /^note /m);
});

test("the CLI's --json carries the notes create returned", async () => {
	const out = sink();
	assert.equal(await main(["--provider", "./fixtures/accept-first-provider.mjs", "--json"], { stdout: out, cwd: HERE, cases: [pass("health.ping")] }), 0);
	const report = JSON.parse(out.text());
	assert.equal(report.computerNotes?.length, 1, out.text());
	assert.match(report.computerNotes[0].computer, /./);
	assert.equal(report.computerNotes[0].note, "network: none; accepted with no answer (no bytes came back): 1.1.1.1:443");
	const text = sink();
	assert.equal(await main(["--provider", "./fixtures/accept-first-provider.mjs"], { stdout: text, cwd: HERE, cases: [pass("health.ping")] }), 0);
	assert.match(text.text(), /^note \S+ \(shared\): network: none; accepted with no answer \(no bytes came back\): 1\.1\.1\.1:443$/m);
});

test("each computer's daemon is in the report under its own name and role, with its own fence: the first hello is not taken for the run's", async () => {
	// The run's computer holds its programs behind a plain network namespace; the case's (a GPU computer on a runtime
	// where root may not make one) behind one in a user namespace of its own. The report keeps both apart.
	const fake = fakeComputers({ notes: ["fence: userns-netns"] });
	const fences = { "fake-1": "netns", "fake-2": "userns-netns" };
	const provider = {
		...fake.provider,
		connect: async (ref) => {
			const connected = await fake.provider.connect(ref);
			return connected.ok ? { ok: true, value: { ...connected.value, hello: { ...connected.value.hello, fence: fences[ref.name] } } } : connected;
		},
	};
	const report = await runConformance(provider, {
		image: IMAGE,
		cases: [
			pass("health.ping", { run: async (t) => void (await t.connect()) }),
			pass("gpu.present", { group: "gpu", computer: "none", run: async (t) => void (await t.connect(await t.create())) }),
		],
	});
	assert.equal(report.core, "pass", JSON.stringify(reasons(report)));
	const daemon = { version: "1.0.0", os: "linux", arch: "amd64" };
	assert.deepEqual(report.daemons, [
		{ computer: "fake-1", role: "shared", ...daemon, fence: "netns" },
		{ computer: "fake-2", role: "gpu.present", ...daemon, fence: "userns-netns" },
	], "one entry per computer, its role and fence its own; a second hello of the run's computer adds none");
	assert.deepEqual(report.computerNotes.map(({ computer, role }) => [computer, role]), [["fake-1", "shared"], ["fake-2", "gpu.present"]]);
	const lines = formatReport(report).trimEnd().split("\n");
	assert.equal(lines[0], "computer conformance · fake · linux, daemon pid1 · computerd 1.0.0 linux/amd64");
	assert.ok(lines.includes("daemon fake-1 (shared): computerd 1.0.0 linux/amd64 · fence netns"), lines.join("\n"));
	assert.ok(lines.includes("daemon fake-2 (gpu.present): computerd 1.0.0 linux/amd64 · fence userns-netns"), lines.join("\n"));
	assert.ok(lines.includes("note fake-2 (gpu.present): fence: userns-netns"), lines.join("\n"));
	const plain = await runConformance(fakeComputers().provider, { image: IMAGE, cases: [pass("health.ping")] });
	assert.deepEqual(plain.daemons.map((one) => Object.hasOwn(one, "fence")), [false], "no fence in hello, none in the report");
	assert.deepEqual(plain.daemons.map((one) => Object.hasOwn(one, "windowManager")), [false], "no window manager in hello, none in the report");
	assert.ok(formatReport(plain).split("\n").includes("daemon fake-1 (shared): computerd 1.0.0 linux/amd64"));
});

test("a computer's daemon in the report carries the window manager its hello says computerd started, as it said it", async () => {
	const fake = fakeComputers();
	const provider = {
		...fake.provider,
		connect: async (ref) => {
			const connected = await fake.provider.connect(ref);
			return connected.ok ? { ok: true, value: { ...connected.value, hello: { ...connected.value.hello, fence: "netns", windowManager: { state: "running" } } } } : connected;
		},
	};
	const report = await runConformance(provider, { image: IMAGE, cases: [pass("health.ping", { run: async (t) => void (await t.connect()) })] });
	assert.equal(report.core, "pass", JSON.stringify(reasons(report)));
	assert.deepEqual(report.daemons, [{ computer: "fake-1", role: "shared", version: "1.0.0", os: "linux", arch: "amd64", fence: "netns", windowManager: { state: "running" } }]);
	assert.ok(formatReport(report).split("\n").includes("daemon fake-1 (shared): computerd 1.0.0 linux/amd64 · fence netns · window manager running"), formatReport(report));
});

test("drift.version passes only on a refusal that is the version drift, never on a create or connect refused for another reason", async () => {
	const DRIFT = "it did not match its spec: hello: the daemon reports version 0.9.0, expected 1.0.0";
	const run = async (other) => {
		const report = await runConformance(fakeComputers().provider, { image: IMAGE, cases: byId("drift.version"), drifted: () => other.provider });
		return [statuses(report)["drift.version"], reasons(report)["drift.version"] ?? ""];
	};
	// A create refused for a reason that is not the version drift fails the case, whatever its words.
	for (const words of [
		"it did not match its spec: network: declared none, read back a connection from inside that reached 1.1.1.1:443",
		"the vendor's API version 2 is not supported here",
	]) {
		const [status, reason] = await run(fakeComputers({ version: "0.9.0", failCreate: words }));
		assert.equal(status, "fail", words);
		assert.match(reason, /the refusal is the version drift/, words);
	}
	// The version drift at create passes, and with another mismatch beside it too.
	assert.deepEqual(await run(fakeComputers({ version: "0.9.0", failCreate: DRIFT })), ["pass", ""]);
	assert.deepEqual(await run(fakeComputers({ version: "0.9.0", failCreate: `${DRIFT}; network: declared none, read back open` })), ["pass", ""]);
	// A connect refused for another reason fails; one refused for the version drift passes.
	const refusing = (message) => {
		const other = fakeComputers({ version: "0.9.0" });
		other.provider.connect = async () => ({ ok: false, error: { code: "refused", message } });
		return other;
	};
	const [status, reason] = await run(refusing("the daemon did not answer hello within 30 s"));
	assert.equal(status, "fail");
	assert.match(reason, /the refusal is the version drift/);
	assert.deepEqual(await run(refusing(DRIFT)), ["pass", ""]);
});

test("refusal-side provider cases pass only on the refusal they test: check's words, gone or not_found, invalid for an ambiguous attach", async () => {
	// A create refused for another reason than what check() refuses fails provider.check-refuses.
	const busy = await runConformance(fakeComputers({ failCreate: "no capacity in this region" }).provider, { image: IMAGE, cases: byId("provider.check-refuses") });
	assert.equal(statuses(busy)["provider.check-refuses"], "fail");
	assert.match(reasons(busy)["provider.check-refuses"], /create's refusal names what check\(\) refused/);
	// A connect to a deleted computer that fails for another reason (a timeout) fails provider.create-release.
	const slow = fakeComputers();
	const connect = slow.provider.connect.bind(slow.provider);
	slow.provider.connect = async (ref, ...rest) => (slow.alive().includes(ref.name) ? connect(ref, ...rest) : { ok: false, error: { code: "timeout", message: "connect timed out" } });
	const released = await runConformance(slow.provider, { image: IMAGE, cases: byId("provider.create-release") });
	assert.equal(statuses(released)["provider.create-release"], "fail");
	assert.match(reasons(released)["provider.create-release"], /connect to a deleted computer: expected gone or not_found, got timeout/);
	// A computer that a call after its delete brings back (a vendor that wakes a machine on the next request: the connect
	// is refused, and the machine comes up behind it) fails provider.create-release.
	const woke = await runConformance(fakeComputers({ wakesDeleted: true }).provider, { image: IMAGE, cases: byId("provider.create-release") });
	assert.equal(statuses(woke)["provider.create-release"], "fail");
	assert.match(reasons(woke)["provider.create-release"], /^attach to the deleted computer, after a connect to it: expected an error \(not_found\), got ok/);
	// An attach by labels two computers match that fails for another reason fails provider.attach.
	const flaky = fakeComputers();
	const attach = flaky.provider.attach.bind(flaky.provider);
	flaky.provider.attach = async (ref) => ("labels" in ref && ref.labels.role === undefined ? { ok: false, error: { code: "timeout", message: "list timed out" } } : attach(ref));
	const attached = await runConformance(flaky.provider, { image: IMAGE, cases: byId("provider.attach") });
	assert.equal(statuses(attached)["provider.attach"], "fail");
	assert.match(reasons(attached)["provider.attach"], /attach by labels two computers match: expected invalid, got timeout/);
	// The good fake still passes all three.
	const good = await runConformance(fakeComputers().provider, { image: IMAGE, cases: byId("provider.check-refuses", "provider.create-release", "provider.attach") });
	assert.deepEqual(statuses(good), { "provider.check-refuses": "pass", "provider.create-release": "pass", "provider.attach": "pass" }, JSON.stringify(reasons(good)));
});

test("planted secrets: a *_SSH_KEY name gets a real private key and its body line is the secret, any other secret name gets the planted string", () => {
	const { values, secrets } = plantSecrets(["COMPUTER_AGENT37_SSH_KEY", "COMPUTER_VENDOR_API_KEY"]);
	assert.equal(createPrivateKey(values[0]).asymmetricKeyType, "ed25519");
	assert.match(secrets[0], /^[A-Za-z0-9+/=]{64}$/);
	assert.ok(values[0].split("\n").includes(secrets[0]));
	assert.match(values[1], /^agentrun-planted-[0-9a-f]{24}$/);
	assert.equal(secrets[1], values[1]);
	assert.notEqual(plantSecrets(["X_SSH_KEY"]).secrets[0], secrets[0]);
});
