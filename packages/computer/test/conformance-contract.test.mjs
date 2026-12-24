// The contract cases (health.declared, health.no-key-in-errors), the protocol version in hello, and the published spec
// (spec/computer) against the code. Fakes only: no network, no vendor, no wall clock.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { conformanceCases, formatReport, runConformance } from "../dist/index.js";
import { FEATURES, PROTOCOL_VERSION } from "../dist/protocol.js";
import { fakePhoneHarness, KEY, PHONED_JAR } from "./fake-phone-harness.mjs";

const { create, memoryLedger } = await import("../dist/phone-harness.js");
const caseOf = (id) => conformanceCases.find((one) => one.id === id);
const statuses = (report) => Object.fromEntries(report.results.map((r) => [r.id, r.status]));
const reasonOf = (report, id) => report.results.find((r) => r.id === id)?.reason ?? "";

/** The least of a case's context these two cases use: a failed assertion throws, a skip throws its reason. */
function context({ hello, capabilities, declared, planted, kept = true }) {
	class Skip extends Error {}
	const t = {
		hello,
		declared,
		ref: CASE_REF,
		// The case's own provider, with the real key: its computer is still there, or (kept false) a planted release let it go.
		provider: { capabilities: () => capabilities, attach: async ({ id }) => (kept && id === CASE_REF.id ? { ok: true, value: { ref: CASE_REF } } : { ok: false, error: { code: "not_found", message: `no computer ${id}` } }) },
		signal: new AbortController().signal,
		runLabels: { "agentrun.conformance": "contract-test" },
		spec: (extra = {}) => ({ image: "android", lifetimeMs: 60_000, network: "none", labels: { "agentrun.conformance": "contract-test" }, ...extra }),
		attempt: (spec, by) => by.create(spec),
		async planted() {
			if (planted === undefined) throw new Skip("no planted provider");
			return planted;
		},
		assert(condition, what) {
			if (!condition) throw new Error(what);
		},
		equal(actual, expected, what) {
			if (actual !== expected) throw new Error(`${what}: ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
		},
		skip(reason) {
			throw new Skip(reason);
		},
	};
	return { t, Skip };
}

/** The case's computer: a real one of the provider's, so each path that takes a ref reaches the vendor. */
const CASE_REF = { id: "phone-0123abcd", name: "computer-0123456789ab" };
const ANDROID = { kind: "android", os: "android", daemon: "none", groups: ["screen", "input.touch", "input.keys", "apps", "ui"], network: ["open"] };
const HELLO = { protocol: PROTOCOL_VERSION, version: "1", os: "android", kind: "android", arch: "amd64", groups: ANDROID.groups };

test("health.declared: hello carries exactly the suite's protocol version, and capabilities() is one of the configurations declared", async () => {
	const declared = caseOf("health.declared");
	assert.equal(declared.level, "core");
	const agree = context({ hello: HELLO, capabilities: ANDROID, declared: [{ kind: "android", groups: [...ANDROID.groups].reverse() }] });
	await declared.run(agree.t);

	// A provider is certified by the suite of its own version, so one a minor step ahead fails here too: the tolerance of
	// a later minor is the wire's, between a server and a driver built apart.
	for (const [protocol, said] of [[undefined, "none"], ["0.1", "0\\.1"], ["0.3", "0\\.3"], ["1.0", "1\\.0"], ["9.0", "9\\.0"]]) {
		const other = context({ hello: { ...HELLO, protocol }, capabilities: ANDROID, declared: [{ kind: "android", groups: ANDROID.groups }] });
		await assert.rejects(declared.run(other.t), new RegExp(`^Error: hello: the computer speaks protocol ${said}, and this suite 0\\.2$`), String(protocol));
	}

	const drifted = context({ hello: HELLO, capabilities: ANDROID, declared: [{ kind: "android", groups: ["screen", "input.touch", "apps"] }] });
	await assert.rejects(declared.run(drifted.t), /capabilities\(\), kind android \[.*\], is one of the configurations the provider declares: android \[screen, input\.touch, apps\]/);

	const none = context({ hello: HELLO, capabilities: ANDROID, declared: undefined });
	await assert.rejects(declared.run(none.t), (error) => error instanceof none.Skip && /no declaration of the provider/.test(error.message));
});

/** A provider whose every call answers in words, built from what each call should say. */
function wordy(say, refs = []) {
	const no = (call) => ({ ok: false, error: { code: "denied", message: say(call) } });
	return {
		id: "wordy",
		version: "1",
		capabilities: () => ANDROID,
		check: () => [],
		testConnection: async () => ({ ok: false, error: { code: "unauthorized", message: say("testConnection") } }),
		list: async () => no("list"),
		attach: async (target) => (refs.push(["attach", target.id ?? "labels"]), no("attach")),
		network: async (ref) => (refs.push(["network", ref.id]), no("network")),
		connect: async (ref) => (refs.push(["connect", ref.id]), no("connect")),
		release: async (ref) => (refs.push(["release", ref.id]), no("release")),
		create: async () => no("create"),
	};
}

test("health.no-key-in-errors: every refusal path is asked, and a planted key in any answer, whole or cut short, fails the case", async () => {
	const noKey = caseOf("health.no-key-in-errors");
	assert.equal(noKey.level, "core");
	assert.deepEqual(noKey.needs, ["secrets"], "a provider that takes no secret skips it as undeclared");
	const secret = "agentrun-planted-0123456789abcdef01234567";
	const asked = [];
	const refs = [];
	const clean = context({ hello: HELLO, capabilities: ANDROID, planted: { provider: wordy((call) => (asked.push(call), `${call}: the vendor refused the key`), refs), secrets: [secret] } });
	await noKey.run(clean.t);
	assert.deepEqual(asked, ["testConnection", "list", "attach", "attach", "network", "connect", "release", "create"], "every refusal path was asked");
	// Each path that takes a ref is asked about the case's own computer, which the provider's shape checks pass, so the
	// planted secret reaches the vendor (review: a made-up ref was refused before it, as E2B's name check does).
	assert.deepEqual(refs, [["attach", CASE_REF.id], ["attach", "labels"], ["network", CASE_REF.id], ["connect", CASE_REF.id], ["release", CASE_REF.id]]);
	// A release with the planted secret that let the computer go fails the case.
	const gone = context({ hello: HELLO, capabilities: ANDROID, kept: false, planted: { provider: wordy(() => "refused"), secrets: [secret] } });
	await assert.rejects(noKey.run(gone.t), /the computer is still there after a release with a planted secret: not_found/);
	// A connect that succeeds with the planted secret and echoes it fails the case, and its connection is still closed.
	let closes = 0;
	const echoing = { ...wordy(() => "refused"), connect: async () => ({ ok: true, value: { hello: { leaked: secret }, close: async () => void (closes += 1) } }) };
	const leaked = context({ hello: HELLO, capabilities: ANDROID, planted: { provider: echoing, secrets: [secret] } });
	await assert.rejects(noKey.run(leaked.t), /connect: what the provider answered holds none of a planted secret/);
	assert.equal(closes, 1, "the connection the failed check found is closed");

	for (const [leak, words] of [
		[(call) => `${call}: the key ${secret} was refused`, "whole"],
		[(call) => `${call}: the key …${secret.slice(-12)} was refused`, "its last 12 characters"],
	]) {
		const leaky = context({ hello: HELLO, capabilities: ANDROID, planted: { provider: wordy(leak), secrets: [secret] } });
		await assert.rejects(noKey.run(leaky.t), /testConnection: what the provider answered holds none of a planted secret/, words);
	}
	// A throw is an answer too: its words are read.
	const throwing = { ...wordy(() => "no"), list: async () => { throw new Error(`list failed for ${secret}`); } };
	const thrown = context({ hello: HELLO, capabilities: ANDROID, planted: { provider: throwing, secrets: [secret] } });
	await assert.rejects(noKey.run(thrown.t), /list: what the provider answered holds none of a planted secret/);
});

test("the phone harness passes both contract cases through the runner: its PROVIDERS entry is its declaration, and a planted key never comes back", { timeout: 120_000 }, async () => {
	const fake = fakePhoneHarness();
	const options = { apiKey: KEY, fetch: fake.fetch, adb: fake.adb, ledger: memoryLedger(), now: fake.clock.now, sleep: fake.clock.sleep, maxLifetimeMs: 10 * 60_000, phoned: PHONED_JAR };
	const provider = await create(options);
	const secret = "agentrun-planted-fedcba9876543210fedcba98";
	const planted = async () => ({ provider: await create({ ...options, apiKey: secret }), secrets: [secret] });
	const ids = ["health.hello", "health.declared", "health.no-key-in-errors"];
	const report = await runConformance(provider, { image: "android", patience: 5000, planted, cases: conformanceCases.filter((one) => ids.includes(one.id)) });
	for (const id of ids) assert.equal(statuses(report)[id], "pass", `${id}: ${reasonOf(report, id)}\n${formatReport(report)}`);
	// Without a planted provider, the no-key case is skipped as undeclared: not part of Core's verdict.
	const bare = await runConformance(await create({ ...options, ledger: memoryLedger() }), { image: "android", patience: 5000, cases: conformanceCases.filter((one) => ids.includes(one.id)) });
	assert.equal(statuses(bare)["health.no-key-in-errors"], "skip");
	assert.deepEqual(bare.results.find((r) => r.id === "health.no-key-in-errors").undeclared, ["secrets"]);
});

test("helloDrift: the protocol is 0.2 or a later 0.x (helloProblem), the daemon version the provider's exactly, older or newer, and a hello with no protocol is refused", async () => {
	const { helloDrift } = await import("../dist/drift.js");
	assert.equal(PROTOCOL_VERSION, "0.2", "the cases below are a 0.2 provider; move them with the version");
	const expected = { version: "1.2.3", kind: "linux", groups: ["exec", "files", "processes"] };
	const hello = { protocol: PROTOCOL_VERSION, version: "1.2.3", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] };
	assert.deepEqual(helloDrift(hello, expected), []);
	// A daemon a minor step ahead speaks the same wire, with more of it: its version still pins the build.
	assert.deepEqual(helloDrift({ ...hello, protocol: "0.3" }, expected), []);
	// 0.1 is before 0.2 replaced apps.ui_tree with ui: another wire, as another major is.
	assert.deepEqual(helloDrift({ ...hello, protocol: "0.1" }, expected), ["hello: the daemon speaks protocol 0.1, and this provider 0.2"]);
	assert.deepEqual(helloDrift({ ...hello, protocol: "1.0" }, expected), ["hello: the daemon speaks protocol 1.0, and this provider 0.2"]);
	const { protocol: _protocol, ...unversioned } = hello;
	assert.deepEqual(helloDrift(unversioned, expected), ["hello: the daemon speaks protocol none, and this provider 0.2"]);
	// The daemon's own version: a patch either way is refused, as is a prerelease tag.
	for (const version of ["1.2.4", "1.2.2", "1.2.3-drift"]) {
		assert.deepEqual(helloDrift({ ...hello, version }, expected), [`hello: the daemon reports version ${version}, expected 1.2.3`], version);
	}
});

test("the bounded guest probe checks the program and effects on every receipt", async () => {
	async function run(badCall, patch) {
		let calls = 0;
		await caseOf("wasm.run-bounded").run({
			equal: assert.equal, deepEqual: assert.deepEqual,
			async call(method, { module }) {
				assert.equal(method, "wasm.run");
				const moduleSha256 = createHash("sha256").update(Buffer.from(module, "base64")).digest("hex");
				const result = ++calls === 2 ? { outcome: "rejected", reason: "instruction limit" } : { outcome: "completed", result: 42 };
				return { moduleSha256, elapsedMs: 3, ...result, effects: [], effectsApplied: false, ...(calls === badCall ? patch : {}) };
			},
		});
		assert.equal(calls, 3);
	}
	await run();
	await assert.rejects(run(1, { elapsedMs: undefined }), /elapsed/);
	await assert.rejects(run(2, { reason: " " }), /reason/);
	await assert.rejects(run(3, { effectsApplied: undefined }), /effectsApplied/);
	await assert.rejects(run(2, { result: 42 }), /no result/);
	await assert.rejects(run(2, { effectsApplied: true }), /hardware effects/);
	await assert.rejects(run(2, { moduleSha256: "0".repeat(64) }), /uploaded module/);
	await assert.rejects(run(3, { outcome: "rejected" }), /module ran/);
	await assert.rejects(run(3, { effects: [{ kind: "pan", value: 1 }] }), /no effects/);
});

test("spec/computer matches protocol.ts, and computerd's protocol version is the TypeScript side's", async () => {
	const root = new URL("../../../", import.meta.url).pathname;
	const checked = await new Promise((resolve) => execFile(process.execPath, ["scripts/generate-computer-spec.mjs", "--check"], { cwd: root, timeout: 120_000 }, (error, stdout, stderr) => resolve({ error, stdout, stderr })));
	assert.equal(checked.error, null, `${checked.stdout}${checked.stderr}`);
	const constants = JSON.parse(readFileSync(new URL("../../../spec/computer/protocol.json", import.meta.url), "utf8"));
	assert.equal(constants.protocolVersion, PROTOCOL_VERSION);
	// A desktop driver implements the base protocol. It must not advertise the embedded extension.
	assert.ok(Object.keys(constants.features).every((key) => !/^(wasm|events)\./.test(key)));
	assert.equal(constants.embeddedFeatures["wasm.named"], FEATURES["wasm.named"]);
	assert.equal(constants.embeddedFeatures["events.temperature_f"], FEATURES["events.temperature_f"]);
	assert.deepEqual({ ...constants.features, ...constants.embeddedFeatures }, FEATURES);
	const go = readFileSync(new URL("../daemon/internal/methods/methods.go", import.meta.url), "utf8");
	assert.equal(/const ProtocolVersion = "([^"]+)"/.exec(go)?.[1], PROTOCOL_VERSION, "computerd's ProtocolVersion is PROTOCOL_VERSION");
});

test("the published schema refuses the params computerd refuses: a map's non-string value and an unknown field; hello and ping take any params, and results stay open", async () => {
	const { default: Ajv } = await import("ajv");
	const schema = JSON.parse(readFileSync(new URL("../../../spec/computer/schema/methods.schema.json", import.meta.url), "utf8"));
	const ajv = new Ajv({ strict: false, allErrors: true });
	ajv.addSchema(schema);
	const shape = (method, side) => ajv.compile({ $ref: `${schema.$id}#/definitions/DaemonMethods/properties/${method}/properties/${side}` });
	const valid = (method, side, value) => shape(method, side)(value);

	assert.equal(valid("exec.run", "params", { argv: ["true"], timeoutMs: 1000, env: { FOO: "bar" } }), true, "a well-formed exec.run");
	assert.equal(valid("exec.run", "params", { argv: ["true"], timeoutMs: 1000, env: { FOO: 123 } }), false, "env holds strings only");
	assert.equal(valid("exec.run", "params", { argv: ["true"], timeoutMs: 1000, shell: true }), false, "an unknown field");
	assert.equal(valid("files.read", "params", { path: "/workspace/notes.txt", extra: 1 }), false, "an unknown field");
	assert.equal(valid("apps.list", "params", {}), true, "no params");
	assert.equal(valid("apps.list", "params", { all: true }), false, "a method that takes no params refuses one");
	assert.equal(valid("input.actions", "params", { actions: [{ type: "move", at: [1, 2], speed: 3 }] }), false, "an action's unknown field");
	// The exceptions: hello and ping read no params, so a newer client's hello is never refused.
	assert.equal(valid("hello", "params", { client: "test", newer: true }), true);
	assert.equal(valid("ping", "params", { anything: 1 }), true);
	// A param's number is whole, as the daemon decodes it; a pixel scroll and a pinch's scale take fractions.
	assert.equal(valid("exec.run", "params", { argv: ["true"], timeoutMs: 1000.5 }), false, "a fractional timeoutMs");
	assert.equal(valid("files.read", "params", { path: "/workspace/notes.txt", offset: 1.5 }), false, "a fractional offset");
	assert.equal(valid("input.actions", "params", { actions: [{ type: "move", at: [1.5, 2] }] }), false, "a fractional point");
	assert.equal(valid("input.actions", "params", { actions: [{ type: "scroll", dx: 0.5, unit: "px" }] }), true, "a pixel scroll's fraction");
	assert.equal(valid("input.actions", "params", { actions: [{ type: "pinch", at: [1, 2], scale: 1.5 }] }), true, "a pinch's scale");
	// ui.act's steps are exactly one shape each, at whole window points; an expect names text or a ref.
	assert.equal(valid("ui.act", "params", { state: "s1", steps: [{ press: "@e1" }, { click: [10, 20], count: 2 }, { type: "hi", into: "@e2" }, { key: "super+s" }, { nav: "back" }, { scroll: "@e3", dy: 300 }, { drag: [[1, 2], [3, 4]], ms: 200 }], expect: { text: "Saved", timeoutMs: 2000 }, foreground: true }), true, "a well-formed ui.act");
	assert.equal(valid("ui.act", "params", { steps: [], expect: { ref: "@e1", gone: true } }), true, "a wait: no steps and an expect");
	assert.equal(valid("ui.act", "params", { steps: [{ press: "@e1", value: "x" }] }), false, "a step with another step's field");
	assert.equal(valid("ui.act", "params", { state: "s1", steps: [{ click: [1.5, 2] }] }), false, "a fractional window point");
	assert.equal(valid("ui.act", "params", { steps: [{ wait: 100 }] }), false, "no wait step: the driver waits");
	assert.equal(valid("ui.observe", "params", { image: { maxEdge: 1024 }, full: true, since: "s1", target: { app: "com.apple.Notes" } }), true, "a well-formed ui.observe");
	assert.equal(valid("ui.observe", "params", { target: { pid: 1 } }), false, "a target's unknown field");
	assert.equal(valid("hello", "result", { protocol: PROTOCOL_VERSION, version: "1", os: "macos", kind: "desktop", arch: "arm64", groups: ["ui"], screen: { width: 1512, height: 982, scale: 2 }, features: { "ui.image": true, "ui.background": { off: "Screen Recording is not granted" } } }), true, "hello's screen and features");
	assert.equal(valid("hello", "result", { protocol: PROTOCOL_VERSION, version: "1", os: "macos", kind: "desktop", arch: "arm64", groups: ["ui"], features: { "ui.image": false } }), false, "a feature is true or off with a reason, never false");
	// A result may carry a field a later minor version adds.
	assert.equal(valid("hello", "result", { protocol: PROTOCOL_VERSION, version: "1", os: "linux", kind: "linux", arch: "amd64", groups: ["exec"], later: 1 }), true);
});
