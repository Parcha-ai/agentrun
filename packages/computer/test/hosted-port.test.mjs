// The shared adapter's port (src/hosted/provider.ts port): a port of a computer's programs opened through the vendor's
// tunnel, over the fake host. The programs run in a network of their own, so the port is carried out by two relays
// (computerd port-in through the daemon, as the computer's user; port-out as root through the vendor's exec), then the
// vendor's tunnel to it is answered, with how the vendor guards it. A port is declared by the descriptor, and the host
// and the descriptor agree.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DAEMON, FAKE_DESCRIPTOR, fakeHost } from "./fake-host.mjs";
import { dialServer } from "./fake-dial-host.mjs";

const { HostedProvider } = await import("../dist/hosted/provider.js");

const dir = mkdtempSync(join(tmpdir(), "computer-port-"));
const DAEMON_PATH = join(dir, "computerd");
writeFileSync(DAEMON_PATH, "a stand-in for computerd, linux/amd64\n");
test.after(() => rmSync(dir, { recursive: true, force: true }));

const TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 500, listedStableMs: 0, mountMs: 2_000 };
const SPEC = { image: "img", lifetimeMs: 600_000, network: "open" };
const PORTS = { ...FAKE_DESCRIPTOR, network: ["none", "open", "allow"], ports: "provider_token" };
const SOCKET = "/run/agentrun/port-8000.sock";

function setup(fakeOptions = {}, options = {}) {
	const fake = fakeHost({ descriptor: PORTS, tunnel: "ok", box: { listening: [8000] }, ...fakeOptions });
	const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS, ...options });
	return { fake, provider };
}
let requests = 0;
async function computer(provider) {
	const created = await provider.create(SPEC, { requestId: `req-${++requests}` });
	assert.equal(created.ok, true, created.ok ? "" : created.error.message);
	return created.value;
}
const only = (fake) => [...fake.machines.values()][0];

test("a provider opens ports exactly where its descriptor declares them and its host has port; the two disagreeing make nothing", () => {
	assert.equal(typeof setup().provider.port, "function");
	assert.equal(new HostedProvider(fakeHost().host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS }).port, undefined, "no ports declared, no host port: none");
	assert.throws(() => new HostedProvider(fakeHost({ descriptor: PORTS }).host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS }), /declares ports, and its host opens none/);
	assert.throws(() => new HostedProvider(fakeHost({ tunnel: "ok" }).host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS }), /declares no ports, and its host opens them/);
});

test("port starts port-in through the daemon as the computer's user, then port-out as root for that user, then answers the vendor's tunnel and its guard; opened again, it answers again", async () => {
	const { fake, provider } = setup();
	const ref = await computer(provider);
	const m = only(fake);
	const opened = await provider.port(ref, 8000);
	assert.equal(opened.ok, true, opened.ok ? "" : opened.error.message);
	assert.deepEqual(opened.value, { url: `https://8000-${m.id}.edge.test`, auth: { type: "provider_token", header: "x-fake-token", value: `token-${m.id}` } });
	assert.deepEqual(m.processes.at(-1).argv, [DAEMON, "port-in", "--port", "8000", "--socket", SOCKET], "port-in, through the daemon's process.start");
	const uid = m.init.user.split(":")[0];
	assert.deepEqual(m.portsOut, [{ port: 8000, socket: SOCKET, uid }], "port-out, as root, for the computer's user");
	const order = fake.calls.map(([name]) => name).filter((name) => name === "port" || name.startsWith("exec port-out"));
	assert.deepEqual(order, ["exec port-out", "port"], "the tunnel is asked only once port-out serves");
	assert.equal((await provider.port(ref, 8000)).ok, true, "opened again");
	assert.deepEqual(fake.tunnels.map(({ port }) => port), [8000, 8000]);
});

test("a port that is not a whole number from 1 to 65535, or a ref that is no computer's, is refused before any call", async () => {
	const { fake, provider } = setup();
	const ref = await computer(provider);
	const before = fake.calls.length;
	for (const port of [0, 65_536, 80.5, -1, "8000", Number.NaN]) {
		const refused = await provider.port(ref, port);
		assert.equal(refused.error?.code, "invalid", String(port));
		assert.match(refused.error.message, /whole number from 1 to 65535/);
	}
	assert.equal((await provider.port({ id: ref.id, name: "not-a-name" }, 8000)).error?.code, "invalid");
	assert.equal(fake.calls.length, before, "no host call");
	assert.deepEqual(fake.tunnels, []);
});

// A host that takes a spec's user runs the computer's daemon, and so port-in, as that user: port-out is told the uid the
// daemon's own probe reads, never the provider's default daemon user, which would refuse port-in's socket. A daemon
// that reads back as root opens nothing.
test("port-out is told the uid the computer's daemon runs as, read from inside: a computer made with user 1000 opens its port; a daemon read back as root opens none", async () => {
	const { fake, provider } = setup({ facts: { daemon: "pid1", user: ["uid"] } });
	const created = await provider.create({ ...SPEC, user: "1000:1000" }, { requestId: `req-${++requests}` });
	assert.equal(created.ok, true, created.ok ? "" : created.error.message);
	const m = only(fake);
	const opened = await provider.port(created.value, 8000);
	assert.equal(opened.ok, true, opened.ok ? "" : opened.error.message);
	assert.deepEqual(m.portsOut, [{ port: 8000, socket: SOCKET, uid: "1000" }], "port-out for the computer's own user");
	m.box.uid = 0;
	const root = await provider.port(created.value, 8001);
	assert.equal(root.error?.code, "refused");
	assert.match(root.error.message, /root/);
	assert.equal(m.portsOut.length, 1, "no port-out for a daemon read back as root");
});

test("a port something else in the machine listens on is refused in port-out's words, and no tunnel is asked; port-in that never served is port-out's refusal too", async () => {
	const held = setup({ box: { listening: [22] }, portOut: "something else listens on port 22 in the machine (the vendor's own service), so it is not opened" });
	const ref = await computer(held.provider);
	const refused = await held.provider.port(ref, 22);
	assert.equal(refused.error?.code, "refused");
	assert.match(refused.error.message, /port 22 .*not carried out .*exit 4.*the vendor's own service/);
	assert.deepEqual(held.fake.tunnels, []);
	// A vendor's exec that answers one stream (Daytona's) has port-out's words on stdout: they are said all the same.
	const one = setup({ box: { listening: [2280] }, portOut: "something else listens on port 2280 in the machine", oneStream: true });
	const saidOnce = await one.provider.port(await computer(one.provider), 2280);
	assert.match(saidOnce.error?.message ?? "", /port 2280 .*exit 4.*something else listens on port 2280/);
	const unserved = setup();
	const other = await computer(unserved.provider);
	// port-in's process ended at once (no socket served): port-out waits for it and says so.
	const machine = only(unserved.fake);
	const realPush = machine.processes.push.bind(machine.processes);
	machine.processes.push = (entry) => realPush({ ...entry, running: false, exitCode: 4 });
	const noIn = await unserved.provider.port(other, 8000);
	assert.equal(noIn.error?.code, "refused");
	assert.match(noIn.error.message, /exit 3.*port-in does not serve/);
	assert.deepEqual(unserved.fake.tunnels, []);
});

test("a tunnel the vendor refuses is said in its words; a computer gone or not running opens nothing", async () => {
	const { fake, provider } = setup({ tunnel: "fail" });
	const ref = await computer(provider);
	const refused = await provider.port(ref, 8000);
	assert.equal(refused.ok, false);
	assert.match(refused.error.message, /gave no tunnel to port 8000 .*no tunnel today/);
	assert.equal((await provider.release(ref, "delete")).ok, true);
	const gone = await provider.port(ref, 8000);
	assert.equal(gone.ok, false);
	assert.equal(fake.tunnels.length, 0);
});

test("a computer that dials this server takes no root command, so it opens no port", async () => {
	const fake = fakeHost({ descriptor: PORTS, tunnel: "ok", facts: { connect: "dial" } });
	const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS, dial: dialServer() });
	const refused = await provider.port({ id: "m-1", name: "computer-0123456789ab" }, 8000);
	assert.equal(refused.error?.code, "unsupported");
	assert.match(refused.error.message, /dials this server/);
	assert.deepEqual(fake.calls, []);
});

test("a port with no listener starts no relay and issues no tunnel, even on reopen", async () => {
	const { provider, fake } = setup({ box: { listening: [] } });
	const ref = await computer(provider);
	const m = only(fake);
	const empty = async () => {
		const processes = m.processes.length;
		const relays = m.portsOut.length;
		const tokens = fake.tunnels.length;
		const result = await provider.port(ref, 8080);
		assert.equal(result.error?.code, "refused");
		assert.equal(result.error.message, "Nothing is listening on port 8080. Start the server first.");
		assert.deepEqual([m.processes.length, m.portsOut.length, fake.tunnels.length], [processes, relays, tokens]);
	};
	await empty();
	m.box.listening = [8080];
	assert.equal((await provider.port(ref, 8080)).ok, true);
	assert.equal(fake.tunnels.length, 1);
	m.box.listening = [8081];
	await empty();
});

test("an unreadable listener table refuses verification before starting either relay", async () => {
	const reason = "cannot verify listeners on port 8080: /proc/net/tcp: permission denied " + "x".repeat(350);
	const { provider, fake } = setup({ box: { listening: null, listenerError: "  " + reason + "\n" } });
	const ref = await computer(provider);
	const result = await provider.port(ref, 8080);
	assert.equal(result.error?.code, "refused");
	assert.equal(result.error.message, `Could not verify the listener on port 8080 (exit 4): ${reason.slice(0, 300)}`);
	assert.deepEqual([only(fake).portsOut, fake.tunnels], [[], []]);
});

test("a listening program inside the gVisor network still gets its tunnel", async () => {
	const { provider, fake } = setup({ facts: { isolation: "gvisor" }, box: { kernel: "4.19.0-gvisor", helloPatch: { fence: "userns-netns" }, listening: [8080] } });
	const opened = await provider.port(await computer(provider), 8080);
	assert.equal(opened.ok, true, opened.ok ? "" : opened.error.message);
	assert.deepEqual(fake.tunnels.map(({ port }) => port), [8080]);
});

test("only a tunnel ending inside the guest asks port-out to bind to loopback", async (t) => {
	const { create } = await import("../dist/lambda.js");
	const { fakeLambda } = await import("./fake-lambda.mjs");
	const lambda = await create(fakeLambda().options);
	for (const [facts, local] of [[{}, false], [lambda.host.facts, true], [lambda.hostFor({ type: "GH200", count: 1 }).facts, true]]) {
		const { fake, provider } = setup({ facts: { ...facts, arch: "amd64" } });
		const ref = await computer(provider);
		const exec = t.mock.method(fake.host, "exec");
		const opened = await provider.port(ref, 8000);
		assert.equal(opened.ok, true, opened.ok ? "" : opened.error.message);
		const scripts = exec.mock.calls.map((call) => call.arguments[1][2]).filter((script) => script.includes(" port-out --port"));
		assert.equal(scripts.length, 1);
		assert.equal(scripts[0].endsWith(" --loopback"), local, scripts[0]);
	}
});
