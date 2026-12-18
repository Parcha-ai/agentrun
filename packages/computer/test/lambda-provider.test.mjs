import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { runToExit } from "../dist/hosted/process.js";
import { create, capacity } from "../dist/lambda.js";
import { PROVIDERS, routeComputer, sweep } from "../dist/index.js";
import { HostedProvider } from "../dist/hosted/provider.js";
import { runHashOf } from "../dist/labels.js";
import { newEd25519 } from "../dist/hosted/ssh-key.js";
import { pemOf } from "../dist/hosted/ssh-exec.js";
import { fakeLambda, listen, offer } from "./fake-lambda.mjs";

const gpu = { type: "H100", count: 1 };
const ctx = { timeoutMs: 900_000 };
const labels = { "agentrun.run": "train", "agentrun.run.server": "scope", "agentrun.epoch": "5", "agentrun.agent": "trainer",
	"agentrun.computer": "1", "agentrun.computer.name": "computer-0123456789ab", "agentrun.computer.deadline": "2026-01-02T00:00:00.000Z" };
const req = { gpu, name: "computer-0123456789ab", image: "lambda-stack", labels, backstopAt: labels["agentrun.computer.deadline"], lifetimeMs: 86400000, egress: true };
const lost = "instance-operations/launch/insufficient-capacity";
const reads = (f) => f.reads.filter((one) => one.path === "/instance-types").length;

test("a scoped launch has four ownership tags, one persisted login key and a distinct host key on every instance", async () => {
	const f = fakeLambda();
	const a = await create(f.options);
	await a.host.create(req, ctx);
	const b = await create(f.options);
	await b.host.create(req, ctx);
	assert.equal(f.keys.length, 1);
	assert.match(f.keys[0].public_key, /^ssh-ed25519 /);
	assert.match(f.keys[0].name, /^agentrun-[a-f0-9]+$/);
	const [first, next] = f.launches;
	assert.deepEqual(first.ssh_key_names, [f.keys[0].name]);
	assert.deepEqual(next.ssh_key_names, first.ssh_key_names);
	assert.equal(first.name, "agentrun-" + runHashOf("train", "scope"));
	assert.equal(first.instance_type_name, "gpu_1x_h100_pcie");
	assert.equal(first.region_name, "west");
	for (const [key, value] of Object.entries({ run: "train", epoch: "5", deadline: req.backstopAt, agent: "trainer" })) {
		assert.ok(first.tags.some((tag) => tag.key === "agentrun-" + key && tag.value === value));
	}
	assert.match(first.user_data, /^#cloud-config\n/);
	assert.match(first.user_data, /ssh_keys:/);
	assert.match(first.user_data, /shutdown.*-h/);
	assert.ok(first.user_data.includes(String(Date.parse(req.backstopAt) / 1000)));
	assert.notEqual(first.user_data, next.user_data);
	assert.equal(first.firewall_rulesets, undefined);
	assert.equal(reads(f), 2);
	assert.ok(next.at - first.at >= 12_000);
	assert.ok(f.reads.every(({ at }, i) => !i || at - f.reads[i - 1].at >= 1000));
});

test("a capacity race rereads once and spaces the only retry in a different region", async () => {
	const f = fakeLambda();
	f.failures.push(lost);
	await (await create(f.options)).host.create(req, ctx);
	assert.equal(reads(f), 2);
	assert.deepEqual(f.launches.map((l) => l.region_name), ["west", "east"]);
	assert.ok(f.launches[1].at - f.launches[0].at >= 12000);
});

test("no capacity names what fits elsewhere, never retries an ambiguous launch or loops on a second loss", async () => {
	for (const failures of [[], [lost, lost], ["invalid-request"]]) {
		const f = fakeLambda();
		f.types.gpu_1x_a10 = offer("gpu_1x_a10", ["south"]);
		if (!failures.length) f.types.gpu_1x_h100_pcie.regions_with_capacity_available = [];
		f.failures.push(...failures);
		await assert.rejects((await create(f.options)).host.create(req, ctx), failures.length === 1 ? /400/ : /capacity.*H100.*A10.*south/i);
		assert.equal(f.launches.length, failures.length);
	}
});

test("a restart pages past unrelated instances and checks ownership again before termination", async () => {
	const f = fakeLambda();
	f.instances.push({ id: "foreign", status: "active", name: "agentrun-test" });
	const { id } = await (await create(f.options)).host.create(req, ctx);
	const host = (await create(f.options)).host;
	const [only, ...others] = await host.list({ "agentrun.run": "train" }, ctx);
	assert.equal(only.id, id);
	assert.deepEqual(only.labels, labels);
	assert.deepEqual(others, []);
	assert.deepEqual(await host.list({ "agentrun.run": "other" }, ctx), []);
	await host.delete("foreign", ctx);
	f.instances[1].tags = f.instances[1].tags.filter(({ key }) => key !== "agentrun-epoch");
	await host.delete(id, ctx);
	assert.deepEqual(f.killed, []);
});

test("boot past the deadline terminates even if active was never observed", async () => {
	const f = fakeLambda();
	f.status = "booting";
	await assert.rejects((await create(f.options)).host.create(req, { timeoutMs: 9000 }), { code: "timeout" });
	assert.deepEqual(f.killed, ["1"]);
});

test("the GPU model selects the daemon architecture and the vendor gives a whole-instance hourly price", async () => {
	const f = fakeLambda();
	f.types.gpu_1x_gh200 = offer("gpu_1x_gh200", ["south"], 273);
	const gh = { type: "GH200", count: 1 };
	const choice = capacity(f.types, gh);
	assert.equal(choice.usdPerHour, 2.73);
	assert.equal(choice.arch, "arm64");
	assert.equal(capacity(f.types, gpu).arch, "amd64");
	const entry = PROVIDERS.find((one) => one.id === "lambda");
	assert.equal(entry.startMs, 1_800_000);
	const route = (gpu) => routeComputer({ kind: "sandbox", prefer: "cheap", gpu }, { providers: [entry], ready: () => undefined }, [], { maxAgeDays: 7 });
	const [pick] = route(gh).picks;
	assert.equal(pick.billing, "per hour, from launch");
	assert.equal(pick.usdPerHour, 2.59);
	assert.equal(route({ type: "GH200", count: 8 }).picks.length, 0);
	const provider = await create(f.options);
	assert.equal(provider.hostFor(gh).facts.arch, "arm64");
	assert.equal(provider.hostFor(gpu).facts.arch, "amd64");
});

async function sshMachine(t, mismatch = false, shutdown) {
	const f = fakeLambda();
	let dial;
	const host = (await create({ ...f.options, shutdown, connect: (...args) => dial(...args) })).host;
	const { id } = await host.create(req, ctx);
	t.after(() => host.delete(id, ctx));
	const key = f.launches[0].user_data.match(/-----BEGIN OPENSSH PRIVATE KEY-----[\s\S]+?-----END OPENSSH PRIVATE KEY-----/)[0].replace(/^\s+/gm, "");
	const log = { users: [], commands: [], destinations: [], publicKey: Buffer.from(f.keys[0].public_key.split(" ")[1], "base64") };
	dial = await listen(t, mismatch ? pemOf(newEd25519()) : key, log);
	return { host, id, log, f, replace: async () => { dial = await listen(t, pemOf(newEd25519()), log); } };
}

for (const mismatch of [true, false]) test("cloud-init pins the SSH host before login, mismatch " + mismatch, async (t) => {
	const { host, id, log } = await sshMachine(t, mismatch);
	const process = host.exec(id, ["id"], { timeoutMs: 3000 });
	if (mismatch) {
		await assert.rejects(process, /host key|verification|handshake/i);
		assert.deepEqual(log.users, []);
		return;
	}
	assert.equal(await (await process).wait(), 0);
	assert.ok(log.users.every((u) => u === "ubuntu"));
	assert.match(log.commands[0], /sudo.*-n.*id/);
	const { url, auth } = await host.port(id, 8080, ctx);
	assert.equal(new URL(url).hostname, "127.0.0.1");
	assert.equal((await fetch(url)).status, 403);
	assert.equal(await (await fetch(url, { headers: { [auth.header]: auth.value } })).text(), "ok");
	assert.deepEqual(log.destinations, [["127.0.0.1", 8080]]);
	assert.ok(!log.request.includes(auth.value));
});

test("simultaneous starts on the same store share one registration and one launch rate limit", async () => {
	const f = fakeLambda();
	const [one, two] = await Promise.all([create(f.options), create(f.options)]);
	await Promise.all([one.host.create(req, ctx), two.host.create(req, ctx)]);
	assert.equal(f.keys.length, 1);
	assert.equal(f.launches.length, 2);
	assert.ok(f.launches[1].at - f.launches[0].at >= 12_000);
	assert.equal(JSON.stringify(one.host).includes(f.options.apiKey), false);
});

test("a library caller can recover and release through another provider object in the same process", async () => {
	const f = fakeLambda();
	delete f.options.secrets;
	const { id } = await (await create(f.options)).host.create(req, ctx);
	const host = (await create(f.options)).host;
	assert.deepEqual((await host.list({}, ctx)).map((m) => m.id), [id]);
	await host.delete(id, ctx);
	assert.deepEqual(f.killed, [id]);
});

test("the launch deadline wins if the only remaining capacity is in the region just refused", async () => {
	const f = fakeLambda();
	f.types.gpu_1x_h100_pcie = offer("gpu_1x_h100_pcie", ["west"]);
	f.failures.push(lost);
	await assert.rejects((await create(f.options)).host.create(req, ctx), /capacity/i);
	assert.equal(f.launches.length, 1);
	assert.equal(reads(f), 2);
});

const fresh = (f) => create({ ...f.options, secrets: fakeLambda().options.secrets, connect: () => assert.fail("must not dial") });
const ref = (id) => ({ id, name: req.name });

test("a fresh store lists and deletes a tagged computer but cannot open its SSH session or a port", async () => {
	const f = fakeLambda();
	const scoped = { ...labels, "agentrun.run.start": "123", "agentrun.workspace": "scope-a", "agentrun.computer.network": "none" };
	const { id } = await (await create(f.options)).host.create({ ...req, labels: scoped }, ctx);
	const provider = await fresh(f);
	const found = await provider.host.list({ "agentrun.run.server": "scope" }, ctx);
	assert.deepEqual(found.map((m) => m.labels), [scoped]);
	assert.equal(found[0].endsAt.toISOString(), req.backstopAt);
	assert.ok(f.instances[0].tags.every(({ value }) => value.length <= 128));
	const message = /this Lambda computer's SSH pin is gone from this server; release it/i;
	await assert.rejects(provider.host.exec(id, ["id"], ctx), message);
	await assert.rejects(provider.host.port(id, 8080, ctx), message);
	for (const answer of [await provider.connect(ref(id)), await provider.attach({ id }), await provider.port(ref(id), 8080)]) {
		assert.equal(answer.ok, false);
		assert.match(answer.error.message, message);
	}
	await provider.host.delete(id, ctx);
	assert.deepEqual(f.killed, [id]);
});

test("the janitor recovers a lost launch response without the login or pin, even while the box is booting", async () => {
	for (const status of ["booting", "active"]) {
		const f = fakeLambda();
		f.status = status;
		const send = f.options.fetch;
		f.options.fetch = async (...args) => {
			const response = await send(...args);
			if (String(args[0]).endsWith("/launch")) throw new Error("response lost");
			return response;
		};
		await assert.rejects((await create(f.options)).host.create(req, ctx), /response lost/);
		const provider = await fresh(f);
		f.now = Date.parse(req.backstopAt) + 1;
		const result = await sweep(provider, { now: new Date(f.now), labels: { "agentrun.run.server": "scope" } });
		assert.equal(result.ok, true, result.error?.message);
		assert.deepEqual(f.killed, ["1"]);
	}
});

test("ownership requires the exact scoped run hash and all five well-formed tags, never a copied name prefix", async () => {
	const f = fakeLambda();
	await (await create(f.options)).host.create(req, ctx);
	const [row] = f.instances;
	const foreign = [
		{ ...row, name: "agentrun-" + runHashOf("another", "scope") },
		{ ...row, name: "agentrun-" + runHashOf("train") },
		{ ...row, tags: [] },
		{ ...row, tags: row.tags.concat(row.tags[0]) },
	];
	for (const [key, invalid] of Object.entries({ "agentrun-run": "", "agentrun-agent": "", "agentrun-epoch": "02",
		"agentrun-deadline": "yesterday", "agentrun-lease": "not-a-secret" })) {
		foreign.push({ ...row, tags: row.tags.filter((tag) => tag.key !== key) });
		foreign.push({ ...row, tags: row.tags.map((tag) => tag.key === key ? { ...tag, value: invalid } : tag) });
	}
	for (const [i, entry] of foreign.entries()) f.instances.push({ ...entry, id: "foreign-" + i });
	const { host } = await fresh(f);
	assert.deepEqual((await host.list({}, ctx)).map((m) => m.id), [row.id]);
	for (const item of f.instances.slice(1)) await host.delete(item.id, ctx);
	assert.deepEqual(f.killed, []);
});

// Only the guest's exec is a stand-in. Reopen the actual provider on the saved
// credentials and vendor response, including attach's lookup, check and probe.
for (const recorded of [true, false]) {
	test(`attach by id and labels checks the GPU from the ${recorded ? "created spec" : "vendor report"} after restart`, async (t) => {
		const { fakeHost } = await import("./fake-host.mjs");
		const f = fakeLambda();
		const saved = { ...labels, "agentrun.computer.image": req.image };
		if (recorded) saved["agentrun.computer.gpu"] = "H100:1";
		const { id } = await (await create(f.options)).host.create({ ...req, labels: saved }, ctx);
		const provider = await create(f.options);
		t.after(() => provider.host.delete(id, ctx));
		const guest = fakeHost();
		const machine = guest.add({ labels: saved, image: req.image });
		machine.init = { deadline: req.backstopAt, user: "2510:2510", display: "" };
		t.mock.method(provider.host, "exec", (target, argv, call) => {
			assert.equal(target, id);
			return guest.host.exec(machine.id, argv, call);
		});
		const byId = await provider.attach({ id });
		const byLabels = await provider.attach({ labels: { "agentrun.run": "train" } });
		for (const attached of [byId, byLabels]) {
			assert.equal(attached.ok, true, attached.error?.message);
			assert.equal(attached.value.id, id);
			assert.deepEqual(attached.value.spec.gpu, recorded ? gpu : { type: "H100-PCIe", count: 1 });
		}
	});
}


test("the store holds SSH material and a launch fingerprint, and a restarted connect and attach select the actual instance architecture", async (t) => {
	const f = fakeLambda();
	const saved = [];
	const put = f.options.secrets.putIfAbsent;
	f.options.secrets.putIfAbsent = (name, value) => { saved.push([name, value]); return put(name, value); };
	const { id } = await (await create(f.options)).host.create(req, ctx);
	assert.equal(saved.length, 3);
	assert.match(saved.find(([key]) => key.startsWith("lambda-account-"))[1], /^[a-f0-9]{64}$/);
	assert.match(saved.find(([key]) => /^lambda-[a-f0-9]{64}$/.test(key))[1], /^SHA256:[A-Za-z0-9+/]{43}$/);
	for (const method of ["connect", "attach"]) {
		t.mock.method(HostedProvider.prototype, method, async function () { return this.host.facts.arch; });
	}
	for (const [name, arch] of [["gpu_1x_gh200", "arm64"], ["gpu_1x_h100_pcie", "amd64"]]) {
		f.instances[0].instance_type.name = name;
		assert.equal(await (await create(f.options)).connect(ref(id)), arch);
		assert.equal(await (await create(f.options)).attach({ id }), arch);
		assert.equal(await (await create(f.options)).attach({ labels: { "agentrun.run": "train" } }), arch);
	}
});

test("the five tags alone recover a plain run, but a malformed epoch, lease or deadline is not ownership", async () => {
	const f = fakeLambda();
	const tags = { run: "example", epoch: "3", agent: "job", deadline: req.backstopAt, lease: "a".repeat(64) };
	const { host } = await fresh(f);
	for (const patch of [{}, { epoch: "-1" }, { epoch: "04" }, { agent: "" }, { deadline: "bad" }, { lease: "short" }]) {
		f.instances.push({ id: String(f.instances.length + 1), status: "active", ip: "192.0.2.7", name: "agentrun-" + runHashOf(tags.run),
			tags: Object.entries({ ...tags, ...patch }).map(([key, value]) => ({ key: "agentrun-" + key, value })) });
	}
	const [machine, ...other] = await host.list({}, ctx);
	assert.deepEqual(other, []);
	assert.equal(machine.id, "1");
	assert.equal(machine.labels["agentrun.run"], tags.run);
	assert.equal(machine.labels["agentrun.epoch"], tags.epoch);
	assert.equal(machine.labels["agentrun.agent"], tags.agent);
	assert.equal(machine.endsAt.toISOString(), tags.deadline);
});

test("WebSocket upgrades need the port token before SSH opens and the guest never sees it", { timeout: 30_000 }, async (t) => {
	const { host, id, log } = await sshMachine(t);
	const { url, auth } = await host.port(id, 8080, ctx);
	const messages = [];
	const open = (token) => new Promise((resolve, reject) => {
		const headers = token === undefined ? {} : { [auth.header]: token };
		const socket = new WebSocket(url.replace(/^http:/, "ws:") + "/echo?channel=1", { headers });
		socket.addEventListener("message", ({ data }) => messages.push(data));
		socket.onerror = () => reject(new Error("upgrade refused"));
		socket.onopen = () => resolve(socket);
	});
	for (const token of [undefined, "not-a-secret"]) {
		await assert.rejects(open(token), /upgrade refused/);
		assert.deepEqual(log.destinations, []);
		assert.deepEqual(log.users, []);
	}
	log.echo = true;
	const socket = await open(auth.value);
	const echo = new Promise((resolve, reject) => {
		socket.onmessage = ({ data }) => {
			if (data === "through the tunnel") resolve();
		};
		socket.onerror = () => reject(new Error("echo failed"));
		socket.onclose = () => reject(new Error("closed before echo"));
	});
	socket.send("through the tunnel");
	await echo;
	assert.deepEqual(messages, ["ready", "through the tunnel"]);
	assert.match(log.request, /^GET \/echo\?channel=1 HTTP\/1\.1\r\n/);
	assert.ok(!log.request.toLowerCase().includes(auth.header));
	assert.ok(!log.request.includes(auth.value));
	assert.deepEqual(log.destinations, [["127.0.0.1", 8080]]);
	const closed = new Promise((resolve) => { socket.onclose = resolve; });
	await host.delete(id, ctx);
	await closed;
});


test("a port reconnects after both instance reads and still refuses a changed SSH host key", async (t) => {
	const { host, id, log, replace } = await sshMachine(t);
	const { url, auth } = await host.port(id, 8080, ctx);
	const request = async () => {
		const response = await fetch(url, { headers: { [auth.header]: auth.value } });
		await response.text();
		return response.status;
	};
	assert.equal(await request(), 200);
	for (const read of [() => host.list({}, ctx), () => host.get(id, ctx)]) {
		await read();
		await log.disconnect();
		const before = log.users.length;
		assert.equal(await request(), 200);
		assert.ok(log.users.length > before);
	}
	await host.get(id, ctx);
	await log.disconnect();
	await replace();
	const before = log.users.length;
	assert.equal(await request(), 502);
	assert.equal(log.users.length, before, "the changed host sees no login");
	assert.equal(log.destinations.length, 3);
});

test("a different lease under the same id inherits neither the connection nor its pin", async (t) => {
	const { host, id, log, f } = await sshMachine(t);
	const { url, auth } = await host.port(id, 8080, ctx);
	const headers = { [auth.header]: auth.value };
	assert.equal(await (await fetch(url, { headers })).text(), "ok");
	const lease = f.instances[0].tags.find((tag) => tag.key === "agentrun-lease");
	lease.value = "a".repeat(64);
	await host.get(id, ctx);
	await assert.rejects(host.exec(id, ["id"], ctx), /SSH pin is gone from this server; release it/);
	const response = await fetch(url, { headers }).catch(() => undefined);
	if (response) assert.equal(response.status, 502);
	assert.equal(log.destinations.length, 1);
});

// Run only the fixture's command and PID script as our test user. The fake sshd
// models the privilege boundary without invoking sudo on the test machine.
for (const mode of ["timeout", "denied", "signal"]) test("SSH stops a privileged command and its child or reports an uncertain kill: " + mode, async (t) => {
	const { host, id, log } = await sshMachine(t);
	const stop = new AbortController();
	const started = Promise.withResolvers();
	const waiting = Promise.withResolvers();
	const exec = host.exec.bind(host);
	t.mock.method(host, "exec", async (...args) => {
		const proc = await exec(...args);
		const wait = proc.wait.bind(proc);
		proc.wait = () => { waiting.resolve(); return wait(); };
		return proc;
	});
	let group;
	let guest = [];
	t.after(() => {
		if (group) try { process.kill(-group, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
	});
	log.exec = (command, channel) => {
		const killing = log.commands.length > 1;
		if (killing && (mode === "denied" || !command.startsWith("sudo -n -- "))) {
			channel.exit(1);
			channel.end();
			return;
		}
		let line = command.replace("sudo -n -- ", "");
		// The fake guest contains only this command and its child. Use their real
		// stat files without walking every process on the machine running the test.
		if (killing) line = line.replace("/proc/[0-9]*/stat", guest.map((pid) => `/proc/${pid}/stat`).join(" "));
		// Exercise the script's own exit status when the final signal fails.
		if (killing && mode === "signal") line = line.replaceAll("kill -KILL", "false -KILL");
		const child = spawn("sh", ["-c", line], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
		if (!killing) {
			group = child.pid;
			child.stdout.once("data", (data) => {
				guest = data.toString().trim().split(" ").map(Number);
				started.resolve(guest);
			});
		}
		child.stderr.pipe(channel.stderr, { end: false });
		channel.on("error", () => {});
		child.on("close", (code) => {
			if (channel.destroyed) return;
			channel.exit(code ?? 137);
			channel.end();
		});
	};
	const result = runToExit(host, id, ["sh", "-c", "sleep 600 & echo $$ $!; wait"], {
		ms: mode === "timeout" ? 1000 : 30000, signal: stop.signal, what: "a command",
	});
	const [pids] = await Promise.all([started.promise, waiting.promise]);
	assert.equal(pids.length, 2);
	for (const pid of pids) assert.ok(process.kill(pid, 0));
	if (mode !== "timeout") stop.abort();
	const answer = await result;
	assert.equal(answer.error.code, mode === "timeout" ? "timeout" : "aborted");
	assert.equal(log.commands.length, 2);
	if (mode === "timeout") {
		for (const command of log.commands) assert.match(command, /^sudo -n -- sh -c /);
		assert.doesNotMatch(answer.error.message, /may still be running/);
		for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
	} else {
		assert.match(answer.error.message, /process may still be running/);
	}
});

for (const stop of ["aborted", "timeout"]) test("a Lambda boot stops progress and terminates the late active machine on " + stop, async (t) => {
	if (stop === "timeout") t.mock.timers.enable({ apis: ["setTimeout"] });
	const f = fakeLambda();
	f.status = "booting";
	const resume = Promise.withResolvers();
	const booting = Promise.withResolvers();
	f.options.sleep = async (ms) => {
		if (ms === 5000) await resume.promise;
		f.now += ms;
	};
	const provider = await create({ ...f.options, timeouts: { createMs: 30000 } });
	const controller = new AbortController();
	const phases = [];
	const creating = provider.create({ gpu, image: "lambda-stack", lifetimeMs: 600_000, network: "none" }, {
		requestId: "late-boot", signal: controller.signal,
		onProgress: (phase) => { phases.push(phase); booting.resolve(); },
	});
	await Promise.race([booting.promise, creating]);
	assert.deepEqual(phases, ["Lambda is still booting"]);
	if (stop === "aborted") controller.abort();
	else t.mock.timers.tick(35000);
	assert.equal((await creating).error.code, stop);
	f.instances[0].status = "active";
	resume.resolve();
	await new Promise(setImmediate);
	assert.deepEqual(f.killed, ["1"]);
	assert.equal(f.instances.length, 0);
	assert.deepEqual(phases, ["Lambda is still booting"]);
});

test("a 25-minute boot still has time to come up in Lambda's start window", async () => {
	const f = fakeLambda();
	f.status = "booting";
	f.options.sleep = async (ms) => {
		f.now += ms;
		if (f.instances[0] && f.now - f.launches[0].at >= 25 * 60_000) f.instances[0].status = "active";
	};
	const phases = [];
	const { machine } = await (await create(f.options)).host.create(req, { timeoutMs: 2_000_000, onProgress: (words) => phases.push(words) });
	assert.deepEqual(phases, ["Lambda is still booting", "Setting up the active Lambda instance"]);
	assert.equal(machine.state, "running");
	assert.deepEqual(f.killed, []);
});

test("Lambda reports a boot still in progress at 30 minutes or at an earlier caller or lifetime bound", async () => {
	for (const [timeoutMs, lifetimeMs, limit] of [[2_000_000, req.lifetimeMs, 1_800_000], [30_000, req.lifetimeMs, 30_000], [60_000, 12_000, 12_000]]) {
		const f = fakeLambda();
		f.status = "booting";
		const start = f.now;
		const host = (await create(f.options)).host;
		await assert.rejects(host.create({ ...req, lifetimeMs }, { timeoutMs }), { code: "timeout", message: /still booting.*deadline/ });
		assert.equal(f.reads.findLast((r) => r.path === "/instances/1").at - start, limit);
		assert.deepEqual(f.killed, ["1"]);
	}
});

test("Lambda streams the exact packed daemon bytes over one sudo SSH channel on either architecture", async (t) => {
	const { host, id, log, f } = await sshMachine(t);
	const chunks = [];
	let exit = 0;
	log.exec = (_command, channel) => {
		channel.on("data", (chunk) => chunks.push(chunk));
		channel.on("end", () => {
			channel.exit(exit);
			channel.end();
		});
	};
	// Cross the SSH channel window, including zero, line breaks and non-UTF-8 bytes.
	const bytes = Buffer.alloc(2 * 1024 * 1024 + 1);
	for (let i = 0; i < bytes.length; i++) bytes[i] = i & 255;
	const path = "/tmp/packed-daemon";
	await host.upload(id, path, bytes, ctx);
	assert.equal(log.commands.length, 1);
	assert.match(log.commands[0], /^sudo -n -- .*umask 077.*packed-daemon/s);
	assert.doesNotMatch(log.commands[0], /base64/);
	assert.deepEqual(Buffer.concat(chunks), bytes);
	exit = 1;
	await assert.rejects(host.upload(id, path, bytes.subarray(0, 10), ctx), /exited with 1/);
	const provider = await create(f.options);
	assert.equal(typeof provider.hostFor({ type: "GH200", count: 1 }).upload, "function");
});

test("delete closes the relay, its SSH connection and even a refused upgrade whose peer never closes", async (t) => {
	const { connect } = await import("node:net");
	const { Server } = await import("node:http");
	const { once } = await import("node:events");
	const { host, id, log } = await sshMachine(t);
	const { url, auth } = await host.port(id, 8765, ctx);
	const port = Number(new URL(url).port);
	const response = await fetch(url, { headers: { [auth.header]: auth.value } });
	assert.equal(await response.text(), "ok");
	const emit = Server.prototype.emit;
	let upgraded;
	t.mock.method(Server.prototype, "emit", function (event, ...args) {
		if (event === "upgrade" && args[1].localPort === port) upgraded = args[1];
		return emit.call(this, event, ...args);
	});
	const peer = connect({ host: "127.0.0.1", port, allowHalfOpen: true });
	t.after(() => peer.destroy());
	peer.write("GET / HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
	assert.match(String((await once(peer, "data"))[0]), /403 Forbidden/);
	assert.equal(log.destinations.length, 1);
	await host.delete(id, ctx);
	await log.closed;
	assert.equal(upgraded.destroyed, true);
	await assert.rejects(once(connect(port, "127.0.0.1"), "connect"), { code: "ECONNREFUSED" });
});

test("runner shutdown drops a remaining relay and SSH session without deleting a machine", async (t) => {
	const shutdown = new AbortController();
	const { host, id, log, f } = await sshMachine(t, false, shutdown.signal);
	const { url, auth } = await host.port(id, 8765, ctx);
	assert.equal(await (await fetch(url, { headers: { [auth.header]: auth.value } })).text(), "ok");
	shutdown.abort();
	await assert.rejects(fetch(url), /fetch failed/);
	await log.closed;
	assert.deepEqual(f.killed, []);
	await assert.rejects(host.port(id, 8765, ctx), /shut down/);
});

test("only a missing instance or that id terminated proves a Lambda interval ended", async () => {
	const f = fakeLambda();
	const provider = await create(f.options);
	await provider.host.create(req, ctx);
	f.instances[0].tags = [];
	for (const status of ["active", "terminating", "unknown", "terminated"]) {
		f.instances[0].status = status;
		const read = await provider.confirmGone("1");
		assert.equal(read.ok, true, read.error?.message);
		assert.equal(read.value, status === "terminated", "a row with unreadable ownership can still be running");
	}
	f.instances.length = 0;
	assert.deepEqual(await provider.confirmGone("1"), { ok: true, value: true });
	for (const answer of [Response.json({ data: { id: "2", status: "terminated" } }), Response.json({}, { status: 503 })]) {
		const other = await create({ ...f.options, fetch: async () => answer });
		const read = await other.confirmGone("1");
		assert.ok(!read.ok || !read.value, "a mismatched or failed read proves nothing");
	}
	assert.deepEqual(f.killed, []);
});

test("a Lambda interval cannot be closed by a different account's 404 or without the launch record", async () => {
	const f = fakeLambda();
	const { id } = await (await create(f.options)).host.create(req, ctx);
	f.instances.length = 0;
	f.reads.length = 0;
	for (const change of [{ apiKey: "not-a-secret" }, { apiUrl: "https://other.example.test" }, { secrets: fakeLambda().options.secrets }]) {
		const read = await (await create({ ...f.options, ...change })).confirmGone(id);
		assert.equal(read.error?.code, "refused", "the launch account cannot be verified");
	}
	assert.equal(f.reads.length, 0);
	assert.deepEqual(await (await create(f.options)).confirmGone(id), { ok: true, value: true });
	assert.equal(f.reads.length, 1);
});

for (const stop of ["timeout", "aborted", "failed"]) test("Lambda terminates the new instance when the fingerprint write cannot finish (" + stop + ")", async (t) => {
	if (stop === "timeout") t.mock.timers.enable({ apis: ["setTimeout"] });
	const f = fakeLambda();
	const began = Promise.withResolvers();
	const blocked = Promise.withResolvers();
	const save = f.options.secrets.putIfAbsent;
	f.options.secrets.putIfAbsent = (key, value) => {
		if (!f.launches.length) return save(key, value);
		began.resolve();
		return blocked.promise;
	};
	const controller = new AbortController();
	const provider = await create({ ...f.options, timeouts: { createMs: 30_000 } });
	const startedAt = f.now;
	const result = stop === "failed"
		? provider.host.create(req, ctx).catch(error => ({ error }))
		: provider.create({ gpu, image: "lambda-stack", lifetimeMs: 600_000, network: "none" }, {
			requestId: "launch-record", signal: controller.signal,
		});
	await Promise.race([began.promise, result]);
	assert.equal(f.instances.length, 1);
	if (stop === "aborted") controller.abort();
	else if (stop === "failed") blocked.reject(new Error("store unavailable"));
	else t.mock.timers.tick(30_000 - (f.now - startedAt));
	await new Promise(setImmediate);
	assert.deepEqual(f.killed, ["1"], "cleanup must not wait for the store");
	assert.equal(f.instances.length, 0);
	const { error } = await result;
	if (stop === "failed") assert.match(error.message, /store unavailable/);
	else assert.equal(error.code, stop);
	blocked.resolve();
	await new Promise(setImmediate);
	assert.deepEqual(f.killed, ["1"]);
});
