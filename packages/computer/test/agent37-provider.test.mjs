// Agent37Provider's host on a fake Agent37 (fake-agent37.mjs): the REST API as a fetch, and an instance's SSH as
// ssh2's own Server on loopback, reached through a fake WebSocket. What Agent37's host decides is tested here: the
// create's body, get, list and delete, the status read-back, extend's GET then whole PATCH of the deadline label, the error
// codes, check()'s shapes and cap, and an exec's stdin, stdout, stderr, exit code and kill. The adapter's lifecycle is
// tested once, against its fake host (hosted-provider.test.mjs); Agent37's own is proven live.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { codeOfError } from "../dist/hosted/process.js";
import { PROVIDERS, offerOf, providerSizes } from "../dist/index.js";
import * as registry from "../dist/providers.js";
import { API_URL, fakeAgent37, fakeRest, isKill, KEY, keyPair, killsExited, MAX_SESSIONS, PROXY } from "./fake-agent37.mjs";
import { refusesHttp } from "./https-refusal.mjs";

const agent37 = await import("../dist/agent37.js");
const { Agent37Provider, create, workspaceOf } = agent37;
const conformanceModule = await import("../dist/conformance/agent37.js");
const { AGENT37_ENV: ENV, settingsFromEnv, sweepScope } = conformanceModule;

const CTX = { timeoutMs: 10_000 };
const COMPUTER = "agentrun.computer";
const SSH_KEY = keyPair().private;
const BARE = "sk_live_bare_key_must_never_be_used";

/** A provider on the fake, and the fake; the sshd is closed after the test. */
async function setup(t, options = {}) {
	const fake = await fakeAgent37();
	t.after(() => fake.sshd.close());
	const provider = new Agent37Provider({ ...fake.options, ...options });
	return { fake, provider, host: provider.host };
}

/** A REST-only provider: no sshd. */
function restOnly(options = {}) {
	const rest = fakeRest();
	const ssh2 = { Client: class {} };
	const provider = new Agent37Provider({ apiKey: KEY, sshKey: SSH_KEY, ssh2, fetch: rest.fetch, apiUrl: API_URL, proxyDomain: PROXY, ...options });
	return { rest, provider, host: provider.host };
}

const request = (labels = {}) => ({ name: "computer-0123456789ab", image: "agent37-base", labels: { [COMPUTER]: "1", "agentrun.computer.name": "computer-0123456789ab", "agentrun.computer.image": "agent37-base", ...labels }, lifetimeMs: 600_000, egress: false });

/** Runs argv to its end: its exit code, stdout and stderr. */
async function run(host, id, argv, input) {
	const proc = await host.exec(id, argv, CTX);
	const out = [];
	const err = [];
	const reading = Promise.all([
		(async () => {
			for await (const chunk of proc.stdout) out.push(Buffer.from(chunk));
		})(),
		(async () => {
			for await (const chunk of proc.stderr) err.push(Buffer.from(chunk));
		})(),
	]);
	if (input !== undefined) await proc.write(Buffer.from(input));
	// With no input, stdin is ended at once, as the adapter does.
	await proc.end();
	const code = await proc.wait();
	await reading;
	return { code, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() };
}

const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

async function until(check, ms = 5_000) {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) return false;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return true;
}

// --- what it declares ---

test("an Agent37 computer is kind linux with daemon child, network none, open and a list read from inside, the sshd's and the web terminal's ports, and a 24 h janitor", () => {
	const { provider } = restOnly();
	const caps = provider.capabilities();
	assert.equal(caps.kind, "linux");
	assert.deepEqual(caps.groups, ["exec", "files", "processes"]);
	assert.equal(caps.daemon, "child");
	assert.equal(caps.lifetime, "janitor");
	assert.equal(caps.maxLifetimeMs, 24 * 3_600_000);
	assert.deepEqual(caps.network, ["none", "open", "allow"], "open and a list through init's egress proxy, which the adapter starts on allow-all");
	assert.deepEqual(caps.allow?.domains?.ports, [80, 443]);
	for (const network of ["none", "open", { allow: ["example.com"] }]) assert.deepEqual(provider.check({ image: "agent37-base", lifetimeMs: 600_000, network }), [], JSON.stringify(network));
	assert.equal(caps.networkReadBack, false);
	assert.deepEqual(caps.vendorAgentPorts, [22022, 7681]);
	assert.deepEqual(caps.mount, ["archil", "sync"]);
	assert.equal(caps.isolation, "vm");
	assert.equal(restOnly({ type: "default" }).provider.capabilities().isolation, "gvisor");
});

test("kind desktop declares the screen and input besides the shell, as its descriptor's desktop configuration does, and starts from the box template", async () => {
	const { PROVIDERS } = await import("../dist/index.js");
	const desktop = restOnly({ kind: "desktop" }).provider.capabilities();
	assert.equal(desktop.kind, "desktop");
	assert.deepEqual(desktop.groups, ["exec", "files", "processes", "screen", "input.pointer", "input.keys", "apps"]);
	assert.equal(desktop.daemon, "child");
	assert.deepEqual(desktop.mount, ["archil", "sync"]);
	const entry = PROVIDERS.find((one) => one.id === "agent37");
	const configuration = entry.capabilities.find((one) => one.kind === "desktop");
	assert.deepEqual(configuration.options, { kind: "desktop" }, "serve builds the desktop with kind desktop");
	assert.deepEqual(configuration.groups, desktop.groups);
	assert.equal(entry.prepareImage, true, "serve starts both kinds from the template prepareImage registers (agent37-image.test.mjs)");
	assert.throws(() => restOnly({ kind: "phone" }), /kind is desktop or linux/);
});

test("the provider takes the key and an optional SSH key as options, a key's contents never a path, and refuses a type or region Agent37 has not", async () => {
	const ssh2 = { Client: class {} };
	await assert.rejects(create({ sshKey: SSH_KEY, ssh2 }), /options\.apiKey/);
	// No SSH key: the provider makes its own on first use (agent37-ssh-key.test.mjs).
	assert.equal((await create({ apiKey: KEY, ssh2 })).id, "agent37");
	assert.throws(() => new Agent37Provider({ apiKey: KEY, ssh2, secrets: { get: async () => undefined } }), /options\.secrets/);
	await assert.rejects(create({ apiKey: KEY, sshKey: "~/.ssh/id_ed25519", ssh2 }), (error) => {
		assert.match(error.message, /never a path/);
		assert.doesNotMatch(error.message, new RegExp(KEY));
		return true;
	});
	assert.throws(() => new Agent37Provider({ apiKey: KEY, sshKey: SSH_KEY, ssh2: {} }), /ssh2 package/);
	for (const apiUrl of ["http://api.agent37.com", "http://127.0.0.1:8080", "http://localhost:8080"]) {
		assert.throws(() => new Agent37Provider({ apiKey: KEY, sshKey: SSH_KEY, ssh2, apiUrl }), refusesHttp("the Agent37 API URL", apiUrl, KEY));
	}
	assert.throws(() => new Agent37Provider({ apiKey: KEY, sshKey: SSH_KEY, ssh2, type: "gpu" }), /vm or default/);
	assert.throws(() => new Agent37Provider({ apiKey: KEY, sshKey: SSH_KEY, ssh2, region: "mars" }), /us, eu or ap-south/);
	assert.throws(() => new Agent37Provider({ apiKey: KEY, sshKey: SSH_KEY, ssh2, region: "eu", type: "default" }), /takes type vm/);
	// ssh2 is the host's package when not given.
	assert.equal((await create({ apiKey: KEY, sshKey: SSH_KEY })).id, "agent37");
});

test("check() refuses more than 4 CPUs (Agent37 would give 4 without saying so), a size that is no shape, a bad template, and metadata past 4 KB", () => {
	const { provider } = restOnly();
	const spec = { image: "agent37-base", lifetimeMs: 600_000, network: "none" };
	const fields = (more) => provider.check({ ...spec, ...more }).map((one) => one.field);
	assert.deepEqual(fields({}), []);
	assert.deepEqual(fields({ cpus: 4, memoryMb: 16_384 }), []);
	assert.deepEqual(fields({ cpus: 2 }), []);
	assert.match(provider.check({ ...spec, cpus: 8 }).find((one) => one.field === "cpus").message, /at most 4 CPUs.*gives 4/);
	assert.deepEqual(fields({ cpus: 3 }), ["cpus"]);
	assert.deepEqual(fields({ cpus: 2, memoryMb: 8192 }), ["memoryMb"]);
	assert.deepEqual(fields({ image: "Not A Template" }), ["image"]);
	assert.deepEqual(fields({ image: "my-template@v3" }), []);
	assert.deepEqual(fields({ labels: { big: "x".repeat(4000) } }), ["labels"]);
	assert.deepEqual(fields({ labels: { small: "x".repeat(100) } }), []);
});

// --- REST ---

test("create posts the template, type, region, name, labels as metadata, deny-all, auto-sleep off and no public port, with the key as a Bearer token", async () => {
	const { rest, host } = restOnly();
	const made = await host.create({ ...request(), cpus: 4, memoryMb: 8192 }, CTX);
	assert.match(made.id, /^[a-z0-9]{10}$/);
	const [call] = rest.calls;
	assert.deepEqual([call.method, call.path, call.auth], ["POST", "/v1/instances", `Bearer ${KEY}`]);
	assert.deepEqual(call.body, {
		template: "agent37-base",
		type: "vm",
		region: "us",
		resources: { cpu: 4, memory: 8, disk: 6 },
		name: "computer-0123456789ab",
		metadata: request().labels,
		network: "deny-all",
		auto_sleep: false,
		public_ports: [],
	});
	await host.create({ ...request(), egress: true }, CTX);
	assert.equal(rest.calls[1].body.network, "allow-all", "egress (an Archil computer's root, or open's or a list's proxy) is allow-all");
	assert.equal(rest.calls[1].body.resources, undefined, "no size asked, none sent");
	await host.create({ ...request(), cpus: 4 }, CTX);
	assert.deepEqual(rest.calls[2].body.resources, { cpu: 4, memory: 8 }, "a partial size keeps the template's disk");
});

test("each named Agent37 size gives discovery and the vendor create the same disk capacity", async () => {
	const entry = PROVIDERS.find(({ id }) => id === "agent37");
	// Each size's price: Agent37's $0.80 a vCPU, $0.70 a GB of memory and $0.08 a GB of disk a month, over 730 hours.
	const presets = [
		["cpu-2x4", { cpu: 2, memory: 4, disk: 4 }, 0.006466],
		["cpu-4x8", { cpu: 4, memory: 8, disk: 6 }, 0.012712],
		["cpu-4x16", { cpu: 4, memory: 16, disk: 12 }, 0.021041],
		["cpu-4x32", { cpu: 4, memory: 32, disk: 24 }, 0.037699],
	];
	for (const kind of ["sandbox", "desktop"]) {
		assert.deepEqual(providerSizes(entry, kind).types.map(({ name }) => name), presets.map(([name]) => name));
		for (const [name, expected, usdPerHour] of presets) {
			const { size } = offerOf({ kind, size: name }, entry);
			assert.deepEqual(size, { via: "type", name, cpus: expected.cpu, memoryGb: expected.memory, diskGb: expected.disk, usdPerHour });
			const { rest, host } = restOnly();
			await host.create({ ...request(), cpus: size.cpus, memoryMb: size.memoryGb * 1024 }, CTX);
			assert.deepEqual(rest.calls[0].body.resources, expected);
		}
	}
});

test("get reads an instance back as a machine; an unknown id is none; list answers the whole workspace, which the adapter matches by labels; delete twice is done", async () => {
	const { rest, host, provider } = restOnly();
	const value = await host.create(request({ "agentrun.conformance": "run-1" }), CTX);
	await host.create(request({ "agentrun.conformance": "run-2" }), CTX);
	const machine = await host.get(value.id, CTX);
	assert.deepEqual(Object.keys(machine).sort(), ["createdAt", "id", "labels", "resources", "state"], "a machine is its id, labels, state, start and size: nothing the adapter does not read");
	assert.equal(machine.id, value.id);
	assert.equal(machine.state, "running");
	assert.deepEqual(machine.createdAt, new Date(1_800_000_000_000));
	assert.equal(machine.labels["agentrun.conformance"], "run-1");
	// get no longer catches 404: the adapter reads not_found as none (hosted-provider.test.mjs).
	const thrown = (call) => call.then(
		() => undefined,
		(error) => error,
	);
	assert.equal(host.errorCode(await thrown(host.get("zzzzzzzzzz", CTX))), "not_found");
	const notAnId = await thrown(host.get("not an id", CTX));
	assert.equal(host.errorCode(notAnId), "not_found", "an id that is not Agent37's is not found, never a URL");
	assert.doesNotMatch(notAnId.message, /https?:|agent37\.app/);
	assert.equal(host.errorCode(await thrown(host.delete("not an id", CTX))), "not_found", "nor is it deleted");
	assert.equal(host.errorCode(await thrown(host.extend("not an id", new Date(), CTX))), "not_found", "nor extended");
	const unreached = await thrown(host.exec("not an id", ["true"], CTX));
	assert.equal(host.errorCode(unreached), "not_found", "nor reached over SSH");
	assert.doesNotMatch(unreached.message, /agent37\.app/, "never a host name");
	// Agent37 filters nothing: its listing is the whole workspace, and the adapter keeps the machines that carry the labels.
	assert.equal((await host.list({ "agentrun.conformance": "run-1" }, CTX)).length, 2);
	assert.deepEqual((await provider.list({ "agentrun.conformance": "run-1" })).value.map((info) => info.ref.id), [value.id]);
	assert.equal(await host.delete(value.id, CTX), undefined);
	assert.equal(host.errorCode(await thrown(host.delete(value.id, CTX))), "not_found", "a repeat's 404 is not_found, which the adapter's delete reads as done");
	assert.equal(rest.instances.has(value.id), false);
	rest.fail("GET", /^\/v1\/instances$/, new Response(JSON.stringify({ data: [], has_more: true }), { status: 200 }));
	await assert.rejects(host.list({}, CTX), /would miss machines/);
});

test("get and list read Agent37's own figures for an instance (vCPUs, memory and disk in GB): the size a create answers, so its time can be priced", async () => {
	const { rest, host } = restOnly();
	const asked = await host.create({ ...request(), cpus: 4, memoryMb: 16384 }, CTX);
	const plain = await host.create(request(), CTX);
	// The answer's own figures, never the request's: Agent37 reads 4 vCPUs, 16 GB of memory and 4 GB of disk.
	assert.deepEqual(rest.instances.get(asked.id).resources, { cpu: 4, memory: 16, disk: 4 });
	assert.deepEqual((await host.get(asked.id, CTX)).resources, { cpus: 4, memoryMb: 16_384, diskGb: 4 });
	assert.deepEqual((await host.get(plain.id, CTX)).resources, { cpus: 2, memoryMb: 4096, diskGb: 4 }, "no size asked: Agent37's default shape, as it answers it");
	const listed = new Map((await host.list({}, CTX)).map((machine) => [machine.id, machine.resources]));
	assert.deepEqual(listed.get(asked.id), { cpus: 4, memoryMb: 16_384, diskGb: 4 }, "listed, the same figures");
	// A figure the answer leaves out, or one that is no positive number, is left out: never guessed.
	rest.instances.get(plain.id).resources = { cpu: 2, memory: 0, disk: "4" };
	assert.deepEqual((await host.get(plain.id, CTX)).resources, { cpus: 2 });
	delete rest.instances.get(plain.id).resources;
	assert.equal(Object.hasOwn(await host.get(plain.id, CTX), "resources"), false, "an answer with no size says none");
});

test("the status mapping: every Agent37 status is one of the adapter's states, and one it does not know is gone with why", async () => {
	const { rest, host } = restOnly();
	const value = await host.create(request(), CTX);
	const states = {
		running: "running",
		provisioning: "starting",
		starting: "starting",
		waking: "starting",
		restarting: "starting",
		updating: "starting",
		stopping: "stopped",
		stopped: "stopped",
		sleeping: "stopped",
		failed: "gone",
		deleting: "gone",
	};
	for (const [status, state] of Object.entries(states)) {
		rest.instances.get(value.id).status = status;
		assert.equal((await host.get(value.id, CTX)).state, state, status);
	}
	// A deleted instance is one Agent37 no longer has: none, as a 404 is, so the wait after a delete ends on it.
	rest.instances.get(value.id).status = "deleted";
	assert.equal(await host.get(value.id, CTX), undefined, "deleted");
	rest.instances.get(value.id).status = "melting";
	const odd = (await host.get(value.id, CTX));
	assert.equal(odd.state, "gone");
	assert.match(odd.why, /melting/);
	rest.instances.get(value.id).status = "failed";
	assert.equal((await host.get(value.id, CTX)).why, "Agent37 reads the instance failed, with no reason given", "a failed instance with no reason still carries a why");
	rest.instances.get(value.id).status_reason = { code: "boot_failed", message: "the VM did not boot" };
	assert.equal((await host.get(value.id, CTX)).why, "the VM did not boot");
});

test("extend, the janitor's: reads the instance, then PATCHes the whole metadata with the deadline label moved, since a PATCH replaces it", async () => {
	const { rest, host } = restOnly();
	assert.equal(host.setLabels, undefined, "no setLabels: extend is the one deadline member");
	const value = await host.create(request({ keep: "me" }), CTX);
	rest.calls.length = 0;
	assert.equal(await host.extend(value.id, new Date("2026-11-13T08:00:00.000Z"), CTX), undefined);
	assert.deepEqual(rest.calls.map((one) => [one.method, one.path]), [
		["GET", `/v1/instances/${value.id}`],
		["PATCH", `/v1/instances/${value.id}`],
	]);
	assert.deepEqual(rest.calls[1].body, { metadata: { ...request({ keep: "me" }).labels, "agentrun.computer.deadline": "2026-11-13T08:00:00.000Z" } });
	assert.equal(rest.instances.get(value.id).metadata.keep, "me");
});

test("the error codes: Agent37's envelope codes, then the status, flat transport codes, and a refused key never echoed", async () => {
	const { rest, host } = restOnly();
	const cases = [
		[401, { error: { code: "invalid_api_key", message: "Invalid API key" } }, "denied"],
		[403, { error: { code: "ip_not_allowed", message: "no" } }, "denied"],
		[400, { error: { code: "invalid_request", message: "bad" } }, "invalid"],
		[402, { error: { code: "insufficient_balance", message: "top up" } }, "limit"],
		[409, { error: { code: "instance_limit_reached", message: "50" } }, "limit"],
		[503, { error: { code: "no_capacity", message: "later" } }, "limit"],
		[429, { error: { code: "rate_limited", message: "slow" } }, "limit"],
		[429, { error: "rate_limited" }, "limit"],
		[404, { error: { code: "not_found", message: "gone" } }, "not_found"],
		[403, {}, "denied"],
		[502, { error: "bad_gateway" }, "vendor"],
		[500, null, "vendor"],
	];
	for (const [status, body, code] of cases) {
		rest.fail("POST", /^\/v1\/instances$/, new Response(body === null ? "oops" : JSON.stringify(body), { status }));
		const error = await host.create(request(), CTX).then(
			() => assert.fail("created"),
			(thrown) => thrown,
		);
		assert.equal(host.errorCode(error), code, `${status} ${JSON.stringify(body)}`);
		assert.match(error.message, new RegExp(`answered ${status}`));
	}
	const wrong = new Agent37Provider({ apiKey: BARE, sshKey: SSH_KEY, ssh2: { Client: class {} }, fetch: rest.fetch, apiUrl: API_URL });
	const refused = await wrong.host.list({}, CTX).catch((error) => error);
	assert.equal(wrong.host.errorCode(refused), "denied");
	assert.doesNotMatch(refused.message, new RegExp(BARE));
	const timeout = Object.assign(new Error("slow"), { name: "TimeoutError" });
	assert.equal(codeOfError(host, timeout), "timeout");
	assert.equal(host.errorCode(Object.assign(new Error("no"), { level: "client-authentication" })), "denied");
});

// --- SSH over the WebSocket ---

test("exec rides wss://{id}-22022.<domain>/ with the key in X-Agent37-Key, and runs argv as given: stdout, stderr and the exit code", async (t) => {
	const { fake, host } = await setup(t);
	const value = await host.create(request(), CTX);
	const result = await run(host, value.id, ["sh", "-c", 'echo "out $1"; echo err >&2; exit 3', "sh", "a b'c"]);
	assert.deepEqual(result, { code: 3, stdout: "out a b'c\n", stderr: "err\n" });
	assert.deepEqual(fake.ws.opened[0], { url: `wss://${value.id}-22022.${PROXY}/`, headers: { "X-Agent37-Key": KEY } });
	assert.equal((await run(host, value.id, ["true"])).code, 0);
	assert.deepEqual(await run(host, value.id, ["printf", "%s|", "$HOME", "*", ""]), { code: 0, stdout: "$HOME|*||", stderr: "" });
});

test("exec's stdin: written in order, then ended; a write after the end is refused", async (t) => {
	const { host } = await setup(t);
	const value = await host.create(request(), CTX);
	const big = Buffer.alloc(3 * 1024 * 1024, 7);
	assert.deepEqual(await run(host, value.id, ["wc", "-c"], big), { code: 0, stdout: `${big.length}\n`, stderr: "" });
	const proc = await host.exec(value.id, ["cat"], CTX);
	const out = [];
	const reading = (async () => {
		for await (const chunk of proc.stdout) out.push(Buffer.from(chunk));
	})();
	await proc.write(Buffer.from("one "));
	await proc.write(Buffer.from("two"));
	await proc.end();
	await assert.rejects(proc.write(Buffer.from("three")), /ended/);
	assert.equal(await proc.wait(), 0);
	await reading;
	assert.equal(Buffer.concat(out).toString(), "one two");
});

test("kill ends the process and every process under it, one that left its process group too, with stdin ended or held open, and wait answers -1", async (t) => {
	const { fake, host } = await setup(t);
	const value = await host.create(request(), CTX);
	for (const [stdin, script] of [
		[false, "sleep 300 & echo $!; sleep 301 & echo $!; wait"],
		[true, "sleep 302 & echo $!; cat; wait"],
		[false, "setsid sleep 303 & echo $!; wait"],
	]) {
		const proc = await host.exec(value.id, ["sh", "-c", script], CTX);
		// stdin ended at once, as the adapter does where it gives none, or held open.
		if (!stdin) await proc.end();
		let text = "";
		const reading = (async () => {
			for await (const chunk of proc.stdout) text += chunk;
		})();
		(async () => {
			for await (const _ of proc.stderr);
		})();
		const want = script.split("echo $!").length - 1;
		assert.ok(await until(() => text.trim().split("\n").filter(Boolean).length === want), "the sleeps started");
		const pids = text.trim().split("\n").map(Number);
		assert.ok(pids.every(alive));
		await proc.kill();
		assert.equal(await proc.wait(), -1);
		await reading;
		// The kill's walk over /proc can outlast the adapter's grace on a loaded host: its end is waited for, then the 5 s.
		assert.ok(await killsExited(fake.sshd), "the kill command exited");
		assert.ok(await until(() => !pids.some(alive)), `every sleep is gone (stdin ${stdin})`);
	}
	// A kill after the process ended is nothing.
	const done = await host.exec(value.id, ["true"], CTX);
	(async () => {
		for await (const _ of done.stdout);
	})();
	(async () => {
		for await (const _ of done.stderr);
	})();
	assert.equal(await done.wait(), 0);
	await done.kill();
});

test("each command starts under the shared pid wrapper, whose line never reaches the command's stderr", async (t) => {
	const { fake, host } = await setup(t);
	const { PID_WRAPPER, shellLine } = await import("../dist/hosted/scripts.js");
	const value = await host.create(request(), CTX);
	assert.deepEqual(await run(host, value.id, ["sh", "-c", "echo said >&2"]), { code: 0, stdout: "", stderr: "said\n" });
	assert.equal(fake.sshd.commands[0], shellLine([...PID_WRAPPER, "sh", "-c", "echo said >&2"]));
});

test("an SSH key pasted onto one line (a password field drops line breaks) is wrapped again and still taken", async (t) => {
	const fake = await fakeAgent37();
	t.after(() => fake.sshd.close());
	for (const sshKey of [fake.sshKey.replace(/\n/g, ""), fake.sshKey.replace(/\n/g, "\r\n"), `  ${fake.sshKey.replace(/\n/g, " ")}  `]) {
		const provider = new Agent37Provider({ ...fake.options, sshKey });
		const value = await provider.host.create(request(), CTX);
		assert.equal((await run(provider.host, value.id, ["true"])).code, 0);
	}
	// The armor of the generated key with its body replaced: no key text sits in this file.
	const body = /\n([\s\S]*)\n(?=-----END)/;
	for (const bad of [fake.sshKey.replace(body, "\nnot base64!\n"), fake.sshKey.replace(body, "\n\n"), "ssh-ed25519 AAAA..."]) {
		assert.throws(() => new Agent37Provider({ ...fake.options, sshKey: bad }), /contents of an SSH private key/);
	}
});

test("a key the edge refuses closes the tunnel before it opens: the exec fails in words, with no key in them", async (t) => {
	const { host } = await setup(t, { apiKey: BARE, fetch: fakeRest({ key: BARE }).fetch });
	const value = await host.create(request(), CTX);
	await assert.rejects(host.exec(value.id, ["true"], CTX), (error) => {
		assert.match(error.message, /tunnel .* was refused \(closed with 1008/);
		assert.doesNotMatch(error.message, new RegExp(BARE));
		return true;
	});
});

test("a tunnel that fails to open is opened again, within the call's bound; after the last try the failure is the call's", async (t) => {
	const { fake, host } = await setup(t);
	const value = await host.create(request(), CTX);
	fake.ws.failNext(2);
	assert.equal((await run(host, value.id, ["true"])).code, 0);
	assert.equal(fake.ws.opened.length, 3, "two failed, the third opened");
	// Each instance below is a fresh one: the first one's connection stays open for its next exec.
	const second = (await host.create(request(), CTX));
	fake.ws.failNext(4);
	await assert.rejects(host.exec(second.id, ["true"], CTX), /failed to open/);
	assert.equal(fake.ws.opened.length, 7, "four tries in all");
	fake.ws.failNext(10);
	const error = await host.exec(second.id, ["true"], { timeoutMs: 300 }).catch((thrown) => thrown);
	assert.equal(codeOfError(host, error), "timeout", "the bound ends the retries");
	fake.ws.failNext(0);
});

test("a tunnel still opening when its call times out or is aborted is closed, not left to open later", async (t) => {
	const { fake, host } = await setup(t);
	const value = await host.create(request(), CTX);
	const before = fake.ws.closedBy.length;
	fake.ws.hangNext(1);
	const timedOut = await host.exec(value.id, ["true"], { timeoutMs: 200 }).catch((thrown) => thrown);
	assert.equal(codeOfError(host, timedOut), "timeout");
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(fake.ws.closedBy.slice(before), [0], "the opening tunnel was closed as the call gave up");
	fake.ws.hangNext(1);
	const stop = new AbortController();
	const aborted = host.exec(value.id, ["true"], { timeoutMs: 30_000, signal: stop.signal }).catch((thrown) => thrown);
	await new Promise((resolve) => setTimeout(resolve, 50));
	stop.abort();
	await aborted;
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(fake.ws.closedBy.slice(before), [0, 0], "and so was the one its caller aborted");
	assert.equal((await run(host, value.id, ["true"])).code, 0, "the next call opens a tunnel of its own");
});

test("an SSH key the instance's sshd does not take is denied", async (t) => {
	const { host } = await setup(t, { sshKey: keyPair().private });
	const value = await host.create(request(), CTX);
	const error = await host.exec(value.id, ["true"], CTX).catch((thrown) => thrown);
	assert.equal(host.errorCode(error), "denied");
});

// --- one SSH connection per instance ---

/** A process exec started, its stdout kept as text as it comes and its stderr drained. */
async function started(host, id, argv, stdin) {
	const proc = await host.exec(id, argv, CTX);
	if (!stdin) await proc.end();
	const seen = { text: "" };
	const reading = (async () => {
		for await (const chunk of proc.stdout) seen.text += Buffer.from(chunk).toString();
	})();
	(async () => {
		for await (const _ of proc.stderr);
	})();
	return { proc, seen, reading };
}

test("two execs on one instance share one WebSocket and one SSH handshake, together or one after the other; another instance has its own", async (t) => {
	const { fake, host } = await setup(t);
	const value = await host.create(request(), CTX);
	// Together, as connect and the live view's watch can start.
	const [a, b] = await Promise.all([run(host, value.id, ["echo", "a"]), run(host, value.id, ["echo", "b"])]);
	assert.deepEqual([a.stdout, b.stdout], ["a\n", "b\n"]);
	// One beside a long one (the bridge, then the watch), then one right after both ended.
	const bridge = await started(host, value.id, ["cat"], true);
	assert.equal((await run(host, value.id, ["echo", "watch"])).stdout, "watch\n");
	await bridge.proc.end();
	assert.equal(await bridge.proc.wait(), 0);
	assert.equal((await run(host, value.id, ["true"])).code, 0);
	assert.equal(fake.ws.opened.length, 1, "one WebSocket");
	assert.equal(fake.sshd.state.logins, 1, "one SSH handshake");
	const other = (await host.create(request(), CTX));
	assert.equal((await run(host, other.id, ["true"])).code, 0);
	assert.equal(fake.ws.opened.length, 2);
	assert.equal(fake.ws.opened[1].url, `wss://${other.id}-22022.${PROXY}/`);
});

test("past 10 channels at once (OpenSSH's MaxSessions) a second connection opens, and kills of 10 execs at once each get a channel", async (t) => {
	const { fake, host } = await setup(t);
	const value = await host.create(request(), CTX);
	const procs = await Promise.all(Array.from({ length: MAX_SESSIONS + 1 }, () => started(host, value.id, ["cat"], true)));
	assert.equal(fake.ws.opened.length, 2);
	assert.equal(fake.sshd.state.logins, 2);
	assert.equal(fake.sshd.state.sessions, MAX_SESSIONS + 1);
	for (const { proc } of procs) await proc.end();
	assert.deepEqual(await Promise.all(procs.map(({ proc }) => proc.wait())), Array(MAX_SESSIONS + 1).fill(0));
	assert.equal((await run(host, value.id, ["true"])).code, 0);
	assert.equal(fake.ws.opened.length, 2, "the next exec takes one of the two");
	// A full connection's execs, all killed at once: their kills go on a connection with room, never refused.
	const other = (await host.create(request(), CTX));
	const sleeps = await Promise.all(Array.from({ length: MAX_SESSIONS }, () => started(host, other.id, ["sh", "-c", "sleep 300 & echo $!; wait"], false)));
	assert.ok(await until(() => sleeps.every(({ seen }) => seen.text.includes("\n"))));
	const pids = sleeps.map(({ seen }) => Number(seen.text.trim()));
	await Promise.all(sleeps.map(({ proc }) => proc.kill()));
	assert.deepEqual(await Promise.all(sleeps.map(({ proc }) => proc.wait())), Array(MAX_SESSIONS).fill(-1));
	assert.ok(await killsExited(fake.sshd), "every kill command exited");
	assert.ok(await until(() => !pids.some(alive)), "every killed group is gone");
});

test("an exec that joins another's handshake keeps its own bound: when the shared one runs out of the first call's time, it opens its own", async (t) => {
	const { fake, host } = await setup(t);
	const value = await host.create(request(), CTX);
	fake.ws.hangNext(1);
	const short = host.exec(value.id, ["true"], { timeoutMs: 600 }).catch((thrown) => thrown);
	await new Promise((resolve) => setTimeout(resolve, 100));
	const long = run(host, value.id, ["echo", "mine"]);
	assert.equal(codeOfError(host, await short), "timeout");
	assert.equal((await long).stdout, "mine\n");
	assert.equal(fake.ws.opened.length, 2, "the hung one, then the late call's own");
});

/** A process's state letter (T stopped), or "gone". */
function stateOf(pid) {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
	} catch {
		return "gone";
	}
}

test("a kill whose walk outlasts the wait for its answer, on an sshd that hangs up a closed channel's command, still ends every process it stopped: none is left stopped", async (t) => {
	// The kill is held mid-walk past the 15 s the adapter waits for its answer, as a loaded host's scheduler can hold it,
	// so its channel is closed under it, and this sshd hangs up the command of a channel that closes. The kill stays
	// stopped until that hangup reaches it (60 s at the latest), so it can't finish before the hangup it must survive.
	const fake = await fakeAgent37({ hangup: true, holdKills: 60_000 });
	t.after(() => fake.sshd.close());
	const host = new Agent37Provider(fake.options).host;
	const value = await host.create(request(), CTX);
	const { proc, seen } = await started(host, value.id, ["sh", "-c", "sleep 304 & echo $!; setsid sleep 305 & echo $!; wait"], false);
	assert.ok(await until(() => seen.text.trim().split("\n").filter(Boolean).length === 2), "the sleeps started");
	const pids = seen.text.trim().split("\n").map(Number);
	// A red run leaves these stopped: ended here by their own pids, whatever the case found.
	t.after(() => {
		for (const pid of pids) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// Gone.
			}
		}
	});
	await proc.kill();
	assert.equal(proc.killConfirmed?.(), false, "a kill with no answer is not called done");
	assert.equal(await proc.wait(), -1);
	assert.equal(fake.sshd.state.held, 1, "the kill was held mid-walk, past the wait for its answer");
	assert.ok(await until(() => fake.sshd.state.hungUpHeld === 1, 15_000), "the held kill was hung up while still stopped");
	// The command's own sh, the pid the kill was given (its last two words: pid and start time), which it stops first.
	const kill = fake.sshd.runs.find(({ command }) => isKill(command));
	const sh = Number(/ (\d+) \d+$/.exec(kill.command)[1]);
	pids.push(sh);
	assert.ok(await killsExited(fake.sshd), "the kill command exited");
	const gone = await until(() => !pids.some(alive));
	assert.ok(gone, `every process is gone, none left stopped (the sh, then the sleeps): ${[sh, ...pids.slice(0, -1)].map((pid) => `${pid} ${stateOf(pid)}`).join(", ")}`);
});

/** An instance whose sshd holds each kill mid-walk for holdKills ms, and one exec on it once script printed count pids. */
async function held(t, holdKills, script, count, args = [], sshd = {}) {
	const fake = await fakeAgent37({ holdKills, ...sshd });
	const pids = [];
	// A red run leaves these stopped or running: ended here by their own pids, whatever the case found.
	t.after(async () => {
		for (const pid of pids) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// Gone.
			}
		}
		await fake.sshd.close();
	});
	const host = new Agent37Provider(fake.options).host;
	const value = await host.create(request(), CTX);
	const { proc, seen } = await started(host, value.id, ["sh", "-c", script, ...args], false);
	const printed = () => seen.text.trim().split("\n").filter(Boolean).map(Number);
	assert.ok(await until(() => printed().length === count), "the processes started");
	pids.push(...printed());
	return { fake, proc, pids, printed };
}

/** The pid the shared kill was given (its command's last two words: pid and start time). */
const killedPid = (fake) => Number(/ (\d+) \d+$/.exec(fake.sshd.runs.find(({ command }) => isKill(command)).command)[1]);

/** Whether pid has ended: gone, or not yet reaped. */
const ended = (pid) => ["gone", "Z", "X"].includes(stateOf(pid));

const states = (pids) => pids.map((pid) => `${pid} ${stateOf(pid)}`).join(", ");

test("a kill whose walk takes longer than the grace answers once the process is gone, not while it is only paused", async (t) => {
	const { fake, proc, pids } = await held(t, 4_000, "sleep 306 & echo $!; wait", 1);
	await proc.kill();
	const all = [killedPid(fake), ...pids];
	assert.equal(fake.sshd.state.held, 1, "the kill was held mid-walk, past the grace");
	assert.ok(all.every(ended), `gone when kill() answers (the sh, then the sleep): ${states(all)}`);
	assert.equal(proc.killConfirmed(), true);
	assert.equal(await proc.wait(), -1);
});

/** A fake sshd's rewrite that puts a shell function in each kill's script, first, before its trap: over the builtin kill. */
const inKill = (define) => (command) => (isKill(command) ? command.replace(`trap "" HUP PIPE`, (first) => `${define()}\n${first}`) : command);

test("the children of a killed process are gone when kill() answers, one started during the walk too", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "kill-walk-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const [go, begun] = [join(dir, "go"), join(dir, "begun")];
	// The first child starts a child of its own once go is there (a builtin loop, so it has none before), then says so.
	const script = `sh -c 'while [ ! -e "$0" ]; do :; done; sleep 307 & echo $!; : >"$1"; wait' "$0" "$1" & echo $!; setsid sleep 308 & echo $!; wait`;
	// Once the walk has paused its first process, and before it looks for any other, it has that child started, then
	// takes longer than the grace.
	const rewrite = inKill(
		() => `kill() { command kill "$@" || return; if [ "$1" = -STOP ] && [ ! -e ${go} ]; then : >${go}; i=0; while [ ! -e ${begun} ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i+1)); done; sleep 4; fi; }`,
	);
	const { fake, proc, pids, printed } = await held(t, undefined, script, 2, [go, begun], { rewrite });
	await proc.kill();
	assert.ok(await until(() => printed().length === 3, 3_000), "a child started during the walk");
	pids.push(printed()[2]);
	const all = [killedPid(fake), ...pids];
	assert.ok(all.every(ended), `all gone when kill() answers: ${states(all)}`);
	assert.equal(proc.killConfirmed(), true);
});

test("a kill that may not end one of the children is not confirmed", async (t) => {
	let spared;
	// The kill's own shell refuses SIGKILL for that one pid, as a kernel does for a process of another user.
	const refusing = () =>
		`kill() { [ "$1" = -KILL ] || { command kill "$@"; return; }; shift; r=0; for p; do if [ "$p" = ${spared} ]; then r=1; else command kill -KILL "$p" || r=1; fi; done; return $r; }`;
	const rewrite = inKill(refusing);
	const { fake, proc, pids } = await held(t, undefined, "sleep 311 & echo $!; wait", 1, [], { rewrite });
	[spared] = pids;
	await proc.kill();
	assert.ok(await killsExited(fake.sshd), "the kill command exited");
	assert.ok(ended(killedPid(fake)), "the command's sh is gone");
	assert.equal(stateOf(spared), "T", "the child the kill may not end is still there, paused");
	assert.equal(proc.killConfirmed(), false);
});

test("on a connection that gives no answer, kill() still ends in a bounded time, and says the kill was not confirmed", { timeout: 40_000 }, async (t) => {
	const { fake, proc } = await held(t, undefined, "echo $$; exec sleep 309", 1);
	fake.ws.silence();
	const from = Date.now();
	await proc.kill();
	assert.ok(Date.now() - from < 20_000, `kill() answered after ${Date.now() - from} ms`);
	assert.equal(await proc.wait(), -1);
	assert.equal(proc.killConfirmed?.(), false);
});

test("a connection lost before a kill confirms nothing", async (t) => {
	const { fake, proc } = await held(t, undefined, "echo $$; exec sleep 310", 1);
	fake.sshd.dropAll();
	assert.equal(await proc.wait(), -1);
	await proc.kill();
	assert.equal(proc.killConfirmed?.(), false);
});

test("kill closes its own channel and leaves another exec on the same connection running", async (t) => {
	const { fake, host } = await setup(t);
	const value = await host.create(request(), CTX);
	const killed = await started(host, value.id, ["sh", "-c", "sleep 300 & echo $!; wait"], false);
	const kept = await started(host, value.id, ["cat"], true);
	assert.ok(await until(() => killed.seen.text.includes("\n")));
	const pid = Number(killed.seen.text.trim());
	await killed.proc.kill();
	assert.equal(await killed.proc.wait(), -1);
	assert.ok(await killsExited(fake.sshd), "the kill command exited");
	assert.ok(await until(() => !alive(pid)), "the killed group is gone");
	await kept.proc.write(Buffer.from("still here"));
	assert.ok(await until(() => kept.seen.text === "still here"), "the other exec still runs");
	await kept.proc.end();
	assert.equal(await kept.proc.wait(), 0);
	assert.equal(fake.ws.opened.length, 1);
	assert.equal(fake.sshd.state.logins, 1);
});

test("a connection that died is never handed out: the next exec opens a fresh one, and a channel the sshd refuses is opened once more on a fresh connection", async (t) => {
	const { fake, host } = await setup(t);
	const value = await host.create(request(), CTX);
	await run(host, value.id, ["true"]);
	fake.sshd.dropAll();
	assert.ok(await until(() => fake.sshd.state.live === 0));
	assert.equal((await run(host, value.id, ["true"])).code, 0);
	assert.equal(fake.ws.opened.length, 2, "after the close was seen");
	fake.sshd.dropAll();
	assert.equal((await run(host, value.id, ["true"])).code, 0);
	assert.equal(fake.ws.opened.length, 3, "and as it closes");
	fake.sshd.refuseSessions(1);
	assert.equal((await run(host, value.id, ["true"])).code, 0);
	assert.equal(fake.ws.opened.length, 4, "the refusing connection takes no more; a fresh one took the exec");
	fake.sshd.refuseSessions(2);
	await assert.rejects(host.exec(value.id, ["true"], CTX), /open failure/i);
	assert.equal(fake.ws.opened.length, 5, "once more, no more");
	assert.ok(await until(() => fake.sshd.state.live === 0), "the refusing connections ended, none holding them");
});

test("a dead tunnel is noticed within 15 s: each connection sets ssh2's keepalive interval and its count, and the two bound it", async (t) => {
	const seen = [];
	const { Client } = (await import("ssh2")).default;
	class Recording extends Client {
		connect(config) {
			seen.push(config);
			return super.connect(config);
		}
	}
	const { host } = await setup(t, { ssh2: { Client: Recording } });
	const value = await host.create(request(), CTX);
	assert.equal((await run(host, value.id, ["true"])).code, 0);
	assert.equal(seen.length, 1);
	const { keepaliveInterval, keepaliveCountMax } = seen[0];
	assert.equal(typeof keepaliveInterval, "number", "the interval is set");
	assert.equal(typeof keepaliveCountMax, "number", "the count is set, never ssh2's default of 3");
	// ssh2 ends the connection at the tick after keepaliveCountMax pings went unanswered: interval × (count + 1) after
	// the last answer (ssh2@1.17.0 lib/client.js sendKA).
	assert.ok(keepaliveInterval > 0 && keepaliveInterval * (keepaliveCountMax + 1) <= 15_000, `${keepaliveInterval} ms × (${keepaliveCountMax} + 1) is within 15 s`);
});

test("a connection with no channel left waits a moment for the next exec, then ends; delete ends it at once, channels and all", async (t) => {
	const { fake, host } = await setup(t);
	const value = await host.create(request(), CTX);
	await run(host, value.id, ["true"]);
	assert.equal(fake.sshd.state.live, 1, "kept for the next exec");
	assert.ok(await until(() => fake.sshd.state.live === 0, 5_000), "then ended");
	const long = await started(host, value.id, ["sh", "-c", "sleep 300 & wait"], false);
	assert.equal(fake.sshd.state.live, 1);
	// A refused channel retires the long one's connection, which the long one still holds; delete ends it all the same.
	fake.sshd.refuseSessions(1);
	const next = await started(host, value.id, ["sh", "-c", "sleep 301 & wait"], false);
	assert.equal(fake.sshd.state.live, 2);
	assert.equal(await host.delete(value.id, CTX), undefined);
	assert.deepEqual(await Promise.all([long.proc.wait(), next.proc.wait()]), [-1, -1], "the channels closed with their connections");
	assert.ok(await until(() => fake.sshd.state.live === 0, 1_000), "ended at once");
	assert.equal(fake.ws.opened.length, 3);
});

// --- the registry and the conformance module ---

test("the registry builds Agent37 from its options alone, and its source reads no environment and writes nowhere", async () => {
	const rest = fakeRest();
	const provider = await registry.providerFor("agent37", { apiKey: KEY, sshKey: SSH_KEY, ssh2: { Client: class {} }, fetch: rest.fetch, apiUrl: API_URL });
	assert.equal(provider.id, "agent37");
	assert.deepEqual(rest.calls, []);
	const source = readFileSync(new URL("../dist/agent37.js", import.meta.url), "utf8");
	assert.doesNotMatch(source, /process\.env/);
	assert.doesNotMatch(source, /COMPUTER_AGENT37_/);
	assert.doesNotMatch(source, /\bconsole\.|process\.(stdout|stderr)/);
	assert.doesNotMatch(source, /^\s*import\s[^(]*from\s+["']ssh2["']/m, "no static import of ssh2");
});

test("the conformance module reads COMPUTER_AGENT37_* alone, needs its live switch first, and its sweep's host and scope need none", async () => {
	const { live, ...names } = ENV;
	assert.equal(live, "AGENTRUN_COMPUTER_LIVE_AGENT37");
	for (const name of Object.values(names)) assert.match(name, /^COMPUTER_AGENT37_[A-Z0-9_]+$/);
	const env = { [ENV.key]: KEY, [ENV.sshKey]: SSH_KEY };
	assert.deepEqual(settingsFromEnv(env), { apiKey: KEY, sshKey: SSH_KEY });
	assert.deepEqual(
		settingsFromEnv({ ...env, [ENV.type]: "default", [ENV.region]: "us", [ENV.kind]: "desktop", [ENV.apiUrl]: API_URL, [ENV.daemon]: "/tmp/computerd", [ENV.maxLifetimeMs]: "3600000", [ENV.user]: "2510:2510", AGENT37_API_KEY: BARE }),
		{ apiKey: KEY, sshKey: SSH_KEY, type: "default", region: "us", kind: "desktop", apiUrl: API_URL, daemonPath: "/tmp/computerd", maxLifetimeMs: 3_600_000, daemonUser: "2510:2510" },
	);
	assert.throws(() => settingsFromEnv({ AGENT37_API_KEY: BARE, AGENT37_SSH_KEY: SSH_KEY }), (error) => /set COMPUTER_AGENT37_API_KEY/.test(error.message) && !error.message.includes(BARE));
	assert.deepEqual(settingsFromEnv({ [ENV.key]: KEY }), { apiKey: KEY }, "COMPUTER_AGENT37_SSH_KEY is optional");
	assert.throws(() => settingsFromEnv({ ...env, [ENV.maxLifetimeMs]: "1h" }), /whole number of milliseconds/);
	const rest = fakeRest();
	const doubles = { ssh2: { Client: class {} }, fetch: rest.fetch };
	await assert.rejects(conformanceModule.createProvider({ env, ...doubles }), /set AGENTRUN_COMPUTER_LIVE_AGENT37=1/);
	await assert.rejects(conformanceModule.createDriftedProvider({ env, ...doubles }), /set AGENTRUN_COMPUTER_LIVE_AGENT37=1/);
	const provider = await conformanceModule.createProvider({ env: { ...env, [ENV.live]: "1" }, ...doubles });
	assert.equal(provider.capabilities().maxLifetimeMs, 30 * 60_000, "a conformance computer lives at most 30 minutes");
	const shorter = await conformanceModule.createProvider({ env: { ...env, [ENV.live]: "1", [ENV.maxLifetimeMs]: "600000" }, ...doubles });
	assert.equal(shorter.capabilities().maxLifetimeMs, 600_000, "a shorter cap from the environment is kept");
	const longer = await conformanceModule.createProvider({ env: { ...env, [ENV.live]: "1", [ENV.maxLifetimeMs]: "3600000" }, ...doubles });
	assert.equal(longer.capabilities().maxLifetimeMs, 30 * 60_000, "a longer one is cut to 30 minutes");
	assert.equal(await conformanceModule.conformanceImage({ env: {} }), "agent37-base");
	assert.equal(await conformanceModule.conformanceImage({ env: { [ENV.template]: "box@v1" } }), "box@v1");
	await assert.rejects(conformanceModule.conformanceImage({ env: { ...env, [ENV.kind]: "desktop" }, ...doubles }), /set AGENTRUN_COMPUTER_LIVE_AGENT37=1/, "a desktop's box template is registered live");
	const desktop = await conformanceModule.createProvider({ env: { ...env, [ENV.live]: "1", [ENV.kind]: "desktop" }, ...doubles });
	assert.equal(desktop.capabilities().kind, "desktop");
	const host = await conformanceModule.createHost({ env, ...doubles });
	assert.equal(host.descriptor.id, "agent37");
	assert.equal(sweepScope({ env }), workspaceOf(KEY));
	assert.doesNotMatch(sweepScope({ env }), new RegExp(KEY));
	assert.notEqual(sweepScope({ env: { ...env, [ENV.key]: BARE } }), sweepScope({ env }), "another key is another workspace");
	assert.deepEqual(rest.calls, []);
	assert.equal(await conformanceModule.mountFor("bind", { env }), undefined);
});

test("the conformance module's drifted twin uploads a daemon of another version", async () => {
	const built = [];
	const drifted = await conformanceModule.createDriftedProvider({
		env: { [ENV.key]: KEY, [ENV.sshKey]: SSH_KEY, [ENV.live]: "1" },
		ssh2: { Client: class {} },
		fetch: fakeRest().fetch,
		buildDaemon: async (version) => {
			built.push(version);
			return "/tmp/computerd-drift";
		},
	});
	assert.equal(built.length, 1);
	assert.match(built[0], /-drift$/);
	assert.equal(drifted.id, "agent37");
});

test("the conformance module's daemon: an option's path over COMPUTER_AGENT37_DAEMON, and the drifted twin uploads the one it built", async () => {
	const rest = fakeRest();
	const env = { [ENV.key]: KEY, [ENV.sshKey]: SSH_KEY, [ENV.live]: "1", [ENV.apiUrl]: API_URL, [ENV.daemon]: "/nonexistent/untangle-env/computerd" };
	const spec = { image: "agent37-base", lifetimeMs: 600_000, network: "none" };
	const options = { env, ssh2: { Client: class {} }, fetch: rest.fetch, daemonPath: "/nonexistent/untangle-option/computerd", buildDaemon: async () => "/nonexistent/untangle-drift/computerd" };
	const made = await (await conformanceModule.createProvider(options)).create(spec, { requestId: "req-untangle-agent37-1" });
	assert.equal(made.ok, false);
	assert.match(made.error.message, /no daemon binary at \/nonexistent\/untangle-option\/computerd/);
	const drifted = await (await conformanceModule.createDriftedProvider(options)).create(spec, { requestId: "req-untangle-agent37-2" });
	assert.equal(drifted.ok, false);
	assert.match(drifted.error.message, /no daemon binary at \/nonexistent\/untangle-drift\/computerd/);
});
