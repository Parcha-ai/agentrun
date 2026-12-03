// Network none on a hosted computer just started (src/hosted/provider.ts, src/isolation.ts networkNoneGate): proven
// from the computer's own state before create answers (the gate: no interface up but lo, no route out, no resolver it can
// reach), in the probe the read-back already runs, with no outside address tried; then the outside addresses tried beside
// the first call (the tripwire, CreatedComputer.tripwire), which deletes the computer and fails in words on any answer,
// and on any probe that did not end in a report. Against the one fake host (test/fake-host.mjs): no vendor, no network.
import assert from "node:assert/strict";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DROPPING_ROUTES, networkNoneGate } from "../dist/isolation.js";
import { fakeHost, LOOPBACK_ROUTES, NETWORK_DESCRIPTOR } from "./fake-host.mjs";

const { HostedProvider } = await import("../dist/hosted/provider.js");

const SPEC = { image: "img", lifetimeMs: 600_000, network: "none" };
const TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 500, listedStableMs: 0, mountMs: 2_000 };
const TARGETS = ["1.1.1.1:443", "8.8.8.8:443"];
const dir = mkdtempSync(join(tmpdir(), "computer-netnone-"));
const DAEMON_PATH = join(dir, "computerd");
writeFileSync(DAEMON_PATH, Buffer.from("a stand-in for computerd, linux/amd64\n"));
test.after(() => rmSync(dir, { recursive: true, force: true }));

function setup(options = {}, fakeOptions = {}) {
	const fake = fakeHost(fakeOptions);
	const notes = [];
	const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS, probeTargets: TARGETS, onNote: (note) => notes.push(note), ...options });
	return { fake, provider, notes };
}
let requests = 0;
const create = (provider, spec = SPEC, requestId = `none-${++requests}`) => provider.create(spec, { requestId });
const made = (result) => {
	assert.equal(result.ok, true, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
	return result.value;
};
const probes = (fake) => fake.requests.filter(({ method, params }) => method === "exec.run" && params.argv[1] === "probe");
const connecting = (request) => request.params.argv.includes("--connect");
const only = (fake) => {
	assert.equal(fake.machines.size, 1);
	return [...fake.machines.values()][0];
};
/** Whether `promise` has settled by now (after every queued microtask and one turn of timers). */
const settled = async (promise) => {
	let done = false;
	void promise.then(() => (done = true));
	await new Promise((resolve) => setImmediate(resolve));
	return done;
};
const route = (family, dst, type, iface, table = 254) => ({ family, dst, type, table, iface });
const clean = () => ({ routes: LOOPBACK_ROUTES, nameservers: ["127.0.0.53"], dns: { listeners: [], incomplete: [] } });

// --- the gate's rule, on a report ---

test("the gate passes a namespace whose routes are the loopback's and dropping defaults alone, with no port-53 listener, whatever resolv.conf names", () => {
	assert.deepEqual([...DROPPING_ROUTES], ["unreachable", "blackhole", "prohibit"]);
	assert.deepEqual(networkNoneGate(clean()), []);
	// Linux's own reject defaults: IPv4's on no interface, IPv6's on lo; and a blackhole or prohibit default anywhere.
	const dropping = [...LOOPBACK_ROUTES, route("inet", "0.0.0.0/0", "unreachable", ""), route("inet6", "::/0", "unreachable", "lo"), route("inet6", "::/0", "blackhole", "eth0"), route("inet", "10.0.0.0/8", "prohibit", "eth0")];
	assert.deepEqual(networkNoneGate({ ...clean(), routes: dropping }), [], "a route that drops what it is given carries nothing out");
	assert.deepEqual(networkNoneGate({ ...clean(), nameservers: ["8.8.8.8", "127.0.0.11"] }), [], "a nameserver nothing in the namespace answers for is no resolver it can reach");
});

test("the gate refuses, each on its own and in words: a default route of either family, a route on another interface, a port-53 listener, and any of the three it could not read", () => {
	const cases = [
		["an IPv4 default route", { routes: [...LOOPBACK_ROUTES, route("inet", "0.0.0.0/0", "unicast", "eth0")] }, /declared none, read back a route out: inet unicast 0\.0\.0\.0\/0 dev eth0/],
		["an IPv6 default route", { routes: [...LOOPBACK_ROUTES, route("inet6", "::/0", "unicast", "eth0")] }, /route out: inet6 unicast ::\/0 dev eth0/],
		["a default route through lo", { routes: [...LOOPBACK_ROUTES, route("inet", "0.0.0.0/0", "unicast", "lo")] }, /route out: inet unicast 0\.0\.0\.0\/0 dev lo/],
		["a route on another interface", { routes: [...LOOPBACK_ROUTES, route("inet", "10.0.0.0/8", "unicast", "eth0")] }, /route out: inet unicast 10\.0\.0\.0\/8 dev eth0/],
		["a route on no interface", { routes: [...LOOPBACK_ROUTES, route("inet", "10.0.0.0/8", "unicast", "")] }, /route out: inet unicast 10\.0\.0\.0\/8$/],
		["a resolver listening", { dns: { listeners: [{ protocol: "udp", address: "127.0.0.53", port: 53 }], incomplete: [] } }, /read back a resolver it can reach: udp 127\.0\.0\.53:53 listens on port 53 \(resolv\.conf names 127\.0\.0\.53\)/],
		["routes null", { routes: null, routesError: "cannot dump the inet routes over rtnetlink: operation not supported" }, /the routes could not be read \(cannot dump the inet routes over rtnetlink: operation not supported\), so no default route is proven absent/],
		["no routes", { routes: undefined }, /the routes could not be read \(the probe reported no routes\)/],
		["a malformed route", { routes: [{ family: "inet", dst: "0.0.0.0/0" }] }, /the routes could not be read \(the probe reported routes/],
		["no nameservers", { nameservers: undefined }, /reported no nameservers, so no resolver is proven unreachable/],
		["no port-53 listeners", { dns: undefined }, /reported no port-53 listeners, so no resolver is proven unreachable/],
		["port-53 listeners not all read", { dns: { listeners: [], incomplete: ["/proc/net/udp: permission denied"] } }, /the port-53 listeners could not all be read \(\/proc\/net\/udp: permission denied\)/],
	];
	for (const [what, patch, words] of cases) {
		const found = networkNoneGate({ ...clean(), ...patch });
		assert.equal(found.length, 1, `${what}: ${JSON.stringify(found)}`);
		assert.match(found[0], words, what);
	}
});

// --- the gate on create ---

test("create under none proves network none from inside before it answers: one probe with no outside address, its report the gate's; create answers once it passed, never waiting on the outside addresses", async () => {
	const { provider, fake } = setup({}, { box: { tripwire: "hang" } });
	const started = Date.now();
	const ref = made(await create(provider));
	assert.ok(Date.now() - started < TIMEOUTS.probeMs, "create did not wait for the outside addresses' probe, which never answers here");
	const all = probes(fake);
	assert.equal(connecting(all[0]), false, "the gate: computerd probe with no target");
	assert.deepEqual(all[0].params.argv, ["/opt/agentrun/computerd", "probe"]);
	assert.equal(all.filter((one) => !connecting(one)).length, 1, "one gate probe: the read-back's own");
	assert.ok(ref.tripwire instanceof Promise, "the tripwire is create's to hand on");
	assert.equal(await settled(ref.tripwire), false, "still trying the outside addresses");
	assert.deepEqual(all.filter(connecting).map((one) => one.params.argv.slice(2)), [TARGETS.flatMap((target) => ["--connect", target])], "the tripwire tried the outside addresses once, beside");
	const wire = await ref.tripwire;
	assert.equal(wire.ok, false, "a probe that never answers is no pass");
	assert.equal(only(fake).deleted, true, "and the computer is deleted");
});

test("a gate that fails refuses create in words, deletes the computer, and tries no outside address", async () => {
	const cases = [
		["an IPv4 default route", { routes: [...LOOPBACK_ROUTES, route("inet", "0.0.0.0/0", "unicast", "eth0")] }, /network: declared none, read back a route out: inet unicast 0\.0\.0\.0\/0 dev eth0/],
		["an IPv6 default route", { routes: [...LOOPBACK_ROUTES, route("inet6", "::/0", "unicast", "eth0")] }, /route out: inet6 unicast ::\/0 dev eth0/],
		["a resolver listening", { dns: { listeners: [{ protocol: "tcp", address: "127.0.0.11", port: 53 }], incomplete: [] } }, /resolver it can reach: tcp 127\.0\.0\.11:53/],
		["routes the probe could not dump", { routes: null }, /the routes could not be read/],
		["a probe that reports none of it", { probe: "no-gate" }, /could not be read.*no nameservers.*no port-53 listeners/],
		["an interface up beside lo", { interfaces: ["lo", "eth0"] }, /daemon network: declared its own \(lo alone\), read back lo, eth0/],
	];
	for (const [what, box, words] of cases) {
		const { provider, fake } = setup({}, { box, lingers: { reads: 1, lists: 1 } });
		const refused = await create(provider);
		assert.equal(refused.error?.code, "refused", what);
		assert.match(refused.error.message, /it did not match its spec: /, what);
		assert.match(refused.error.message, words, what);
		assert.match(refused.error.message, /was deleted/, what);
		assert.equal(only(fake).deleted, true, what);
		assert.equal(probes(fake).filter(connecting).length, 0, `${what}: no outside address tried`);
	}
});

// --- the tripwire ---

test("the tripwire: an outside address that answers deletes the computer and fails in words; its request is refused after", async () => {
	const { provider, fake } = setup({}, { box: { reached: ["1.1.1.1:443"] } });
	const requestId = `none-${++requests}`;
	// The fake's probe answers at once, before the listing's wait ends: the tripwire may settle before create answers.
	const ref = made(await create(provider, SPEC, requestId));
	const wire = await ref.tripwire;
	assert.equal(wire.ok, false);
	assert.equal(wire.error.code, "refused");
	assert.match(wire.error.message, new RegExp(`the computer ${ref.name} was deleted: network: declared none, read back an answer from 1\\.1\\.1\\.1:443`));
	assert.equal(only(fake).deleted, true);
	const again = await create(provider, SPEC, requestId);
	assert.equal(again.ok, false, "the request's computer was given up on: no second one under it");
	assert.equal(fake.machines.size, 1);
});

test("the tripwire: a probe that errors, exits non-zero, writes no report or never answers fails in words and deletes the computer, never a pass", async () => {
	const cases = [
		["error", /the probe in computer-[0-9a-f]{12} failed: .*the probe could not be started/],
		["exit 1", /the probe in computer-[0-9a-f]{12} exited with 1: computerd probe: socket: too many open files/],
		["garbage", /wrote what is not its report: not json/],
		["hang", /did not answer within 1 s/],
	];
	for (const [tripwire, words] of cases) {
		const { provider, fake } = setup({}, { box: { tripwire } });
		const ref = made(await create(provider));
		const wire = await ref.tripwire;
		assert.equal(wire.ok, false, tripwire);
		assert.match(wire.error.message, /network none's tripwire could not try the outside addresses, so it proves nothing: /, tripwire);
		assert.match(wire.error.message, words, tripwire);
		assert.match(wire.error.message, /was deleted/, tripwire);
		assert.equal(only(fake).deleted, true, tripwire);
	}
});

test("the tripwire: nothing answering passes and leaves the computer; an address that accepted and sent nothing back is said on onNote, no failure", async () => {
	const { provider, fake, notes } = setup();
	const ref = made(await create(provider));
	assert.deepEqual(await ref.tripwire, { ok: true, value: undefined });
	assert.equal(only(fake).deleted, false);
	assert.deepEqual(notes, [{ computer: ref.name, note: "network: none; accepted with no answer (no bytes came back): 1.1.1.1:443, 8.8.8.8:443" }]);
	assert.deepEqual(ref.notes ?? [], ["the daemon was installed by root (uid 0), as root"], "create's notes no longer carry the accepted ones: create answered before they were tried");
	const quiet = setup({}, { box: { accepted: [] } });
	const none = made(await create(quiet.provider));
	assert.deepEqual(await none.tripwire, { ok: true, value: undefined });
	assert.deepEqual(quiet.notes, [], "nothing accepted: nothing said");
});

test("open and a list are as before: no gate rule on their routes, no tripwire, the outside addresses and the relay tried before create answers", async () => {
	for (const network of ["open", { allow: ["example.com"] }]) {
		const { provider, fake } = setup({}, { descriptor: NETWORK_DESCRIPTOR, box: { routes: [...LOOPBACK_ROUTES, route("inet", "0.0.0.0/0", "unicast", "lo")] } });
		const ref = made(await create(provider, { ...SPEC, network }));
		assert.equal(ref.tripwire, undefined, JSON.stringify(network));
		assert.equal(probes(fake).filter(connecting).length, 1, `${JSON.stringify(network)}: the read-back's probe, before create answered`);
	}
});

test("attach under none is as before: its read-back tries the outside addresses, with no gate and no tripwire", async () => {
	const { provider, fake } = setup();
	const ref = made(await create(provider));
	await ref.tripwire;
	const before = probes(fake).length;
	const attached = made(await provider.attach({ id: ref.id }));
	assert.equal(attached.tripwire, undefined);
	const after = probes(fake).slice(before);
	assert.ok(after.some(connecting), "attach's probe tries the outside addresses");
	only(fake).box.routes = null;
	made(await provider.attach({ id: ref.id }), "the gate is create's alone: attach reads no routes");
});
