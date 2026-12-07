// SandboxPleaseProvider's host against a recorder of SandboxPlease's REST API (a fetch that answers in the OpenAPI's
// shapes): what the host sends for create, get, list, exec, upload and extend, and how it reads the answers back; and its
// exec, through the exec pre-check, against an API that runs each command on this machine (fake-sandboxplease.mjs). The
// adapter's lifecycle is tested once, against its fake host (hosted-provider.test.mjs); SandboxPlease's own is proven live.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { localExec } from "./fake-sandboxplease.mjs";
import { refusesHttp } from "./https-refusal.mjs";

const { SandboxPleaseProvider, LABELS_PATH } = await import("../dist/sandboxplease.js");
const { SANDBOXPLEASE_ENV: ENV, settingsFromEnv, createProvider, createHost, conformanceImage, sweepScope } = await import("../dist/conformance/sandboxplease.js");
const { checkExecStream, formatExecStream } = await import("../dist/conformance/exec-stream.js");

const KEY = "sandboxplease_fake_key_0123456789";
const API = "https://api.example.test/v1";
const CTX = { timeoutMs: 5_000 };
const ID = "sbx_0123";
const NAME = "computer-0123456789ab";
const HAS_PROC = existsSync("/proc/self/stat");
const request = (more = {}) => ({ name: NAME, image: "sandboxplease/base", labels: { "agentrun.computer": "1", "agentrun.computer.name": NAME }, lifetimeMs: 600_000, backstopAt: new Date(Date.now() + 3_600_000).toISOString(), egress: false, ...more });
const sandbox = (id, status, more = {}) => ({ id, status, sandbox: "e2b/standard", provider: "e2b", size: { name: "standard", cpu: 2, memory_gb: 4 }, started_at: "2026-12-07T00:00:00Z", ...more });

/** The words of a shell line as sh reads them: plain, or single-quoted with '\'' for a quote. */
function wordsOf(line) {
	return [...line.matchAll(/'((?:[^']|'\\'')*)'|(\S+)/g)].map(([, quoted, plain]) => (quoted === undefined ? plain : quoted.replaceAll("'\\''", "'")));
}

/** A fetch that records each call and answers what route(method, path, body) gives: [status, json] or a Response. */
function recorder(route, options = {}) {
	const calls = [];
	const fetch = async (url, init) => {
		const { pathname, search } = new URL(url);
		const path = `${pathname.replace(/^\/v1/, "")}${search}`;
		const body = init.body === undefined ? undefined : typeof init.body === "string" ? JSON.parse(init.body) : Buffer.from(init.body);
		const words = typeof body?.cmd === "string" ? wordsOf(body.cmd) : undefined;
		calls.push({ method: init.method, path, body, words, auth: init.headers.Authorization, idempotency: init.headers["Idempotency-Key"] });
		const aborted = new Promise((_, fail) => init.signal?.addEventListener("abort", () => fail(init.signal.reason), { once: true }));
		const answer = (await Promise.race([route(init.method, path, body, words), aborted])) ?? [404, { error: { code: "not_found", message: "Nothing with this id belongs to your account." } }];
		if (answer instanceof Response) return answer;
		const [status, json] = answer;
		return new Response(json === undefined ? null : typeof json === "string" ? json : JSON.stringify(json), { status });
	};
	const provider = new SandboxPleaseProvider({ apiKey: KEY, apiUrl: API, fetch, ...options });
	return { calls, host: provider.host, provider };
}

/** An NDJSON body of exec events. */
const ndjson = (...events) => new Response(events.map((one) => `${JSON.stringify(one)}\n`).join(""), { status: 200 });
/** Which of the host's scripts a recorded exec runs: its sh -c script's first words. */
const scriptOf = (call) => call.words?.[2] ?? "";

test("create sends the template, size, routing as given and the timeout to the backstop under an Idempotency-Key, then writes the labels as root", async () => {
	const { calls, host } = recorder((method, path) => {
		if (method === "POST" && path === "/sandboxes") return [201, sandbox(ID, "running")];
		if (method === "POST" && path.endsWith("/exec")) return [200, { exit_code: 0, stdout: "", stderr: "" }];
	}, { sandbox: "e2b", provider: { only: ["e2b"], allow_fallbacks: false, require: { pause: true } } });
	const req = request({ cpus: 2, memoryMb: 4096 });
	const made = await host.create(req, CTX);
	assert.deepEqual([made.id, made.machine.state, made.machine.labels, made.machine.resources], [ID, "running", req.labels, { cpus: 2, memoryMb: 4096 }]);
	const { timeout, ...body } = calls[0].body;
	assert.deepEqual(body, { sandbox: "e2b", template: "sandboxplease/base", size: { cpu: 2, memory_gb: 4 }, provider: { only: ["e2b"], allow_fallbacks: false, require: { pause: true } } });
	assert.ok(timeout > 3_590 && timeout <= 3_600, `timeout ${timeout} counts to the backstop`);
	assert.equal(calls[0].idempotency, `agentrun-${NAME}-${req.backstopAt}`);
	assert.equal(calls[0].auth, `Bearer ${KEY}`);
	assert.deepEqual([calls[1].path, calls[1].words.at(-1)], [`/sandboxes/${ID}/exec`, JSON.stringify(req.labels)]);
	assert.match(calls[1].words[2], new RegExp(`sudo -n[\\s\\S]*${LABELS_PATH.replaceAll(".", "\\.")}`));
	const plain = recorder((method, path) => (path === "/sandboxes" ? [201, sandbox(ID, "running")] : [200, { exit_code: 0, stdout: "", stderr: "" }]));
	await plain.host.create(request(), CTX);
	assert.deepEqual([plain.calls[0].body.sandbox, plain.calls[0].body.size, plain.calls[0].body.provider], ["auto", undefined, undefined]);
});

test("a sandbox whose labels could not be written is deleted, since no listing would find it, and create fails in words", async () => {
	const { calls, host } = recorder((method, path) => {
		if (method === "POST" && path === "/sandboxes") return [201, sandbox(ID, "running")];
		if (method === "POST" && path.endsWith("/exec")) return [200, { exit_code: 1, stdout: "", stderr: "sudo: a password is required" }];
		if (method === "DELETE") return [200, sandbox(ID, "killed")];
	});
	await assert.rejects(host.create(request(), CTX), /writing the labels .* failed \(exit 1\): sudo: a password is required/);
	assert.deepEqual(calls.at(-1).method + " " + calls.at(-1).path, `DELETE /sandboxes/${ID}`);
});

test("SandboxPlease's refusals are read by their code: credits and the account's caps are limit, a bad key denied, in the API's words", async () => {
	const cases = [
		[402, "insufficient_credits", "limit"],
		[403, "new_account_limit", "limit"],
		[429, "too_many_sandboxes", "limit"],
		[401, "invalid_key", "denied"],
		[400, "no_eligible_provider", "refused"],
	];
	for (const [status, code, want] of cases) {
		const { host } = recorder(() => [status, { error: { code, message: `the ${code} message`, hint: "the hint" } }]);
		await assert.rejects(host.create(request(), CTX), (error) => error.code === want && error.message.includes(`${status} ${code}: the ${code} message the hint`), code);
	}
});

test("get reads the status and the labels file, a killed sandbox, or one that ended before its labels were read, as none; list reads each running sandbox's labels, keeps those that carry them and leaves out one its provider fails to read", async () => {
	const files = { sbx_a: { "agentrun.computer": "1", "agentrun.computer.name": "computer-a" }, sbx_b: { "agentrun.computer": "1", "agentrun.computer.name": "computer-b" } };
	const listed = [sandbox("sbx_a", "running"), sandbox("sbx_b", "running"), sandbox("sbx_other", "running"), sandbox("sbx_ending", "running"), sandbox("sbx_broken", "running"), sandbox("sbx_paused", "paused"), sandbox("sbx_gone", "killed")];
	const { calls, host } = recorder((method, path) => {
		if (path === "/sandboxes") return [200, { data: listed }];
		if (path.startsWith("/sandboxes/sbx_ending/files")) return [409, { error: { code: "sandbox_ended", message: "Sandbox sbx_ending ended: killed" } }];
		if (path.startsWith("/sandboxes/sbx_broken/files")) return [502, { error: { code: "provider_error", message: "GET /files returned 404", hint: "Retry the call." } }];
		const files_ = /^\/sandboxes\/(\w+)\/files\?path=(.*)$/.exec(path);
		if (files_) return decodeURIComponent(files_[2]) === LABELS_PATH && files[files_[1]] ? [200, files[files_[1]]] : [404, { error: { code: "not_found", message: "no such file" } }];
		const one = listed.find((s) => path === `/sandboxes/${s.id}`);
		if (one) return [200, one];
	});
	const found = await host.list({ "agentrun.computer": "1" }, CTX);
	assert.deepEqual(
		found.map((m) => [m.id, m.state, m.labels["agentrun.computer.name"]]),
		[
			["sbx_a", "running", "computer-a"],
			["sbx_b", "running", "computer-b"],
		],
	);
	assert.deepEqual(
		(await host.list({ "agentrun.computer.name": "computer-b" }, CTX)).map((m) => m.id),
		["sbx_b"],
	);
	await assert.rejects(host.get("sbx_broken", CTX), (error) => error.code === "vendor", "get still says the read failed");
	assert.ok(!calls.some((c) => c.path.startsWith("/sandboxes/sbx_paused/files") || c.path.startsWith("/sandboxes/sbx_gone/files")), "no file read of a sandbox that is not running");
	const a = await host.get("sbx_a", CTX);
	assert.deepEqual([a.state, a.labels, a.createdAt, a.resources], ["running", files.sbx_a, new Date("2026-12-07T00:00:00Z"), { cpus: 2, memoryMb: 4096 }]);
	assert.deepEqual([(await host.get("sbx_paused", CTX)).state, await host.get("sbx_gone", CTX), await host.get("sbx_ending", CTX)], ["stopped", undefined, undefined]);
	await assert.rejects(host.get("sbx_missing", CTX), (error) => error.code === "not_found");
});

test("exec starts argv detached, reads its output from the byte read to after a read that ended early (each bounded under 300 s), writes stdin as base64, and reads the exit code once it ended", async () => {
	const reads = [ndjson({ type: "stdout", data: ".\ufeffhé" }, { type: "stderr", data: ".e" }, { type: "exit", exit_code: 0 }), ndjson({ type: "stdout", data: ".llo" }, { type: "stderr", data: "." }, { type: "exit", exit_code: 0 })];
	const states = ["1 6 1 -", "0 9 1 7"];
	const { calls, host } = recorder((method, path, body, words) => {
		if (!path.endsWith("/exec")) return undefined;
		if (body.stream) return reads.shift();
		const script = words[2];
		if (script.includes("mkfifo")) return [200, { exit_code: 0, stdout: "", stderr: "" }];
		if (script.includes("stat -c %s out")) return [200, { exit_code: 0, stdout: `${states.shift()}\n`, stderr: "" }];
		return [200, { exit_code: 0, stdout: "", stderr: "" }];
	});
	const proc = await host.exec(ID, ["cat", "it's"], CTX);
	const start = calls[0].words;
	const dir = start[5];
	assert.match(dir, /^\/tmp\/\.agentrun-exec-[0-9a-f]{16}$/);
	assert.deepEqual(start.slice(6), ["cat", "it's"]);
	await proc.write(Buffer.from("hi\n"));
	const [out, err] = await Promise.all([proc.stdout, proc.stderr].map(async (stream) => Buffer.concat(await stream.toArray()).toString()));
	assert.deepEqual([out, err, await proc.wait()], ["\ufeffhéllo", "e", 7]);
	const streamed = calls.filter((c) => c.body?.stream).map((c) => c.words.slice(-3));
	assert.deepEqual(streamed, [
		[dir, "1", "1"],
		[dir, "7", "2"],
	]);
	assert.ok(calls.filter((c) => c.body?.stream).every((c) => c.body.timeout < 300), "each read ends before Node's fetch gives up on a silent body (300 s)");
	const write = calls.find((c) => scriptOf(c).includes("base64 -d >in"));
	assert.deepEqual(write.words.slice(-2), [dir, Buffer.from("hi\n").toString("base64")]);
	assert.ok(scriptOf(calls.at(-1)).includes("rm -rf"), "its directory removed once its exit was read");
});

test("kill runs the shared pid kill as root and ends the output read at once; a write after the process ended says so", async () => {
	let hold;
	const { calls, host } = recorder((method, path, body, words) => {
		if (body?.stream) return new Promise((done) => (hold = done));
		if (words?.[2].includes("[ -p in ]")) return [200, { exit_code: 3, stdout: "", stderr: "" }];
		return [200, { exit_code: 0, stdout: "", stderr: "" }];
	});
	const proc = await host.exec(ID, ["sleep", "600"], CTX);
	while (hold === undefined) await new Promise((resolve) => setImmediate(resolve));
	await assert.rejects(proc.write(Buffer.from("x")), /the process has ended/);
	await proc.kill();
	assert.equal(await proc.wait(), -1);
	const kill = calls.at(-1);
	assert.match(scriptOf(kill), /sudo -n/);
	assert.match(kill.words.at(-1), /\/proc/, "the shared pid kill");
	hold(ndjson());
});

test("the exec pre-check passes against an API that runs each command here, a U+FEFF that starts its streams dropped as SandboxPlease drops it", { timeout: 120_000 }, async (t) => {
	if (!HAS_PROC) return t.skip("no /proc here");
	const local = localExec();
	t.after(local.close);
	const { host } = new SandboxPleaseProvider({ apiKey: KEY, apiUrl: API, fetch: local.fetch });
	const report = await checkExecStream(host, ID, { longMs: 2_000, stepMs: 10_000, largeBytes: 512 * 1024, largeMs: 60_000, unreadMs: 1_000 });
	assert.equal(report.pass, true, formatExecStream(report));
});

test("check refuses before any call an image that is not one word, a size SandboxPlease does not take, and labels its file can't hold", async () => {
	const { calls, provider } = recorder(() => [201, sandbox(ID, "running")]);
	const spec = { image: "sandboxplease/base", lifetimeMs: 600_000, network: "none" };
	const cases = [
		["an image with a space", { image: "my image" }, "image", /SandboxPlease template/],
		["half a CPU", { cpus: 0.5 }, "cpus", /whole number of CPUs/],
		["memory not in GiB", { memoryMb: 3000 }, "memoryMb", /whole number of GiB/],
		["a label name with a space", { labels: { "my team": "x" } }, "labels", /"my team"/],
		["labels past 64 KiB", { labels: { team: "x".repeat(70_000) } }, "labels", /labels come to at most 65536 bytes/],
	];
	for (const [name, more, field, words] of cases) {
		const refusals = provider.check({ ...spec, ...more });
		assert.deepEqual(
			refusals.map((one) => one.field),
			[field],
			name,
		);
		assert.match(refusals[0].message, words, name);
	}
	assert.deepEqual(provider.check({ ...spec, cpus: 2, memoryMb: 4096, labels: { team: "test" } }), []);
	const made = await provider.create({ ...spec, labels: { "my team": "x" } }, { requestId: "request-1" });
	assert.deepEqual([made.ok, made.error?.code, calls.length], [false, "refused", 0]);
});

test("upload puts the bytes at the path through the files API; extend writes the labels again with the deadline moved", async () => {
	const { calls, host } = recorder((method, path) => {
		if (path.includes("/files?")) return method === "PUT" ? [200, { path: "/tmp/agentrun/computerd.gz" }] : [200, { "agentrun.computer": "1" }];
		return [200, { exit_code: 0, stdout: "", stderr: "" }];
	});
	await host.upload(ID, "/tmp/agentrun/computerd.gz", new Uint8Array([1, 2, 3]), CTX);
	assert.deepEqual([calls[0].method, calls[0].path, [...calls[0].body]], ["PUT", `/sandboxes/${ID}/files?path=%2Ftmp%2Fagentrun%2Fcomputerd.gz`, [1, 2, 3]]);
	await host.extend(ID, new Date("2026-12-07T01:00:00Z"), CTX);
	assert.deepEqual(JSON.parse(calls.at(-1).words.at(-1)), { "agentrun.computer": "1", "agentrun.computer.deadline": "2026-12-07T01:00:00.000Z" });
});

test("the options are checked before any call: the key, where sandboxes run, and routing that is an object", () => {
	assert.throws(() => new SandboxPleaseProvider({ apiKey: KEY, provider: ["e2b"] }), /options\.provider is an object of SandboxPlease's routing preferences/);
	assert.throws(() => new SandboxPleaseProvider({ apiKey: KEY, sandbox: "" }), /options\.sandbox is "auto"/);
	assert.throws(() => new SandboxPleaseProvider({ apiKey: "" }), /options\.apiKey, the SandboxPlease API key, is required/);
});

test("the conformance module reads COMPUTER_SANDBOXPLEASE_* alone, after its live switch; the sweep's host needs none and its scope never shows the key", async () => {
	assert.throws(() => settingsFromEnv({ SANDBOXPLEASE_API_KEY: KEY }), (error) => /set COMPUTER_SANDBOXPLEASE_API_KEY/.test(error.message) && !error.message.includes(KEY));
	const env = { [ENV.key]: KEY };
	assert.deepEqual(settingsFromEnv({ ...env, [ENV.apiUrl]: API, [ENV.sandbox]: "e2b" }), { apiKey: KEY, apiUrl: API, sandbox: "e2b" });
	await assert.rejects(createProvider({ env }), /set AGENTRUN_COMPUTER_LIVE_SANDBOXPLEASE=1/);
	assert.equal((await createProvider({ env: { ...env, [ENV.live]: "1" } })).capabilities().maxLifetimeMs, 30 * 60_000);
	assert.equal((await createHost({ env })).descriptor.id, "sandboxplease");
	assert.equal(await conformanceImage({ env: {} }), "sandboxplease/base");
	assert.equal(await conformanceImage({ env: { [ENV.image]: "e2b/code-interpreter" } }), "e2b/code-interpreter");
	assert.match(sweepScope({ env }), /sha256:[0-9a-f]{12}/);
	assert.doesNotMatch(sweepScope({ env }), new RegExp(KEY));
});

test("the API URL is https alone, so the key never crosses in the clear: the provider refuses another before any call", async () => {
	const heard = [];
	const fetch = async (url) => (heard.push(url), new Response("{}", { status: 200 }));
	for (const apiUrl of ["http://api.sandboxplease.com/v1", "http://127.0.0.1:8080", "ws://api.sandboxplease.com"]) {
		assert.throws(() => new SandboxPleaseProvider({ apiKey: KEY, apiUrl, fetch }), refusesHttp("the SandboxPlease API URL", apiUrl, KEY));
		await assert.rejects(createProvider({ env: { [ENV.key]: KEY, [ENV.live]: "1", [ENV.apiUrl]: apiUrl } }), refusesHttp("the SandboxPlease API URL", apiUrl, KEY));
	}
	assert.deepEqual(heard, [], "no call went out");
});
