import assert from "node:assert/strict";
import test from "node:test";
import { create, capacity } from "../dist/lambda.js";
import { PROVIDERS, routeComputer } from "../dist/index.js";
import { runHashOf } from "../dist/labels.js";
import { newEd25519 } from "../dist/hosted/ssh-key.js";
import { pemOf } from "../dist/hosted/ssh-exec.js";
import { fakeLambda, listen, offer } from "./fake-lambda.mjs";

const gpu = { type: "H100", count: 1 };
const ctx = { timeoutMs: 900_000 };
const labels = { "agentrun.run": "train", "agentrun.run.server": "scope", "agentrun.epoch": "5", "agentrun.agent": "trainer",
	"agentrun.computer.name": "test", "agentrun.computer.deadline": "2026-01-02T00:00:00.000Z" };
const req = { gpu, name: "test", image: "lambda-stack", labels, backstopAt: labels["agentrun.computer.deadline"], lifetimeMs: 86400000, egress: true };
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
	assert.equal(entry.startMs, 900000);
	const route = (gpu) => routeComputer({ kind: "sandbox", prefer: "cheap", gpu }, { providers: [entry], ready: () => undefined }, [], { maxAgeDays: 7 });
	const [pick] = route(gh).picks;
	assert.equal(pick.billing, "per hour, from launch");
	assert.equal(pick.usdPerHour, 2.59);
	assert.equal(route({ type: "GH200", count: 8 }).picks.length, 0);
	const provider = await create(f.options);
	assert.equal(provider.hostFor(gh).facts.arch, "arm64");
	assert.equal(provider.hostFor(gpu).facts.arch, "amd64");
});

for (const mismatch of [true, false]) test("cloud-init pins the SSH host before login, mismatch " + mismatch, async (t) => {
	const f = fakeLambda();
	let dial;
	const host = (await create({ ...f.options, connect: (...args) => dial(...args) })).host;
	const { id } = await host.create(req, ctx);
	t.after(() => host.delete(id, ctx));
	const key = f.launches[0].user_data.match(/-----BEGIN OPENSSH PRIVATE KEY-----[\s\S]+?-----END OPENSSH PRIVATE KEY-----/)[0].replace(/^\s+/gm, "");
	const log = { users: [], commands: [], destinations: [], publicKey: Buffer.from(f.keys[0].public_key.split(" ")[1], "base64") };
	dial = await listen(t, mismatch ? pemOf(newEd25519()) : key, log);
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
