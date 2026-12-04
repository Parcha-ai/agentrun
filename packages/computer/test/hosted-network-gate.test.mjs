// The network gate on every form (src/hosted/provider.ts, src/isolation.ts networkGate): a hosted computer just started
// under open or a list is held to the namespace network none is, before create answers: lo alone up, no default route,
// no route on another interface, nothing on port 53, and nothing it could not read. Its programs reach out through
// init's relay on their loopback alone, which carries each connection to the egress proxy outside, where names resolve.
// A refusal deletes the computer and fails create in words naming the form. Against the one fake host
// (test/fake-host.mjs): no vendor, no network.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as isolation from "../dist/isolation.js";
import { fakeHost, LOOPBACK_ROUTES, NETWORK_DESCRIPTOR } from "./fake-host.mjs";

const { HostedProvider } = await import("../dist/hosted/provider.js");
const { EGRESS_RELAY } = await import("../dist/hosted/network.js");

const TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 500, listedStableMs: 0, mountMs: 2_000 };
const TARGETS = ["1.1.1.1:443", "8.8.8.8:443"];
const ALLOW = { allow: ["example.com", "api.example.com", "example.org"] };
/** Each form under the gate, and how its refusals name it. */
const FORMS = [
	["open", "open", "open"],
	["a list of three", ALLOW, "allow \\(3 hosts\\)"],
	["a list of one", { allow: ["example.com"] }, "allow \\(1 host\\)"],
];
const dir = mkdtempSync(join(tmpdir(), "computer-netgate-"));
const DAEMON_PATH = join(dir, "computerd");
writeFileSync(DAEMON_PATH, Buffer.from("a stand-in for computerd, linux/amd64\n"));
test.after(() => rmSync(dir, { recursive: true, force: true }));

function setup(fakeOptions = {}) {
	const fake = fakeHost({ descriptor: NETWORK_DESCRIPTOR, ...fakeOptions });
	const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS, probeTargets: TARGETS });
	return { fake, provider };
}
let requests = 0;
const create = (provider, network) => provider.create({ image: "img", lifetimeMs: 600_000, network }, { requestId: `gate-${++requests}` });
const probes = (fake) => fake.requests.filter(({ method, params }) => method === "exec.run" && params.argv[1] === "probe");
const connecting = (request) => request.params.argv.includes("--connect");
const only = (fake) => {
	assert.equal(fake.machines.size, 1);
	return [...fake.machines.values()][0];
};
const route = (family, dst, type, iface, table = 254) => ({ family, dst, type, table, iface });
const clean = () => ({ routes: LOOPBACK_ROUTES, nameservers: ["127.0.0.53"], dns: { listeners: [], incomplete: [] } });

// --- the rule, on a report ---

test("networkGate: one rule for every form, its words naming the form; none's words as they were, a list's by its count", () => {
	assert.equal(typeof isolation.networkGate, "function", "isolation.ts exports networkGate(report, network)");
	const out = { routes: [...LOOPBACK_ROUTES, route("inet", "0.0.0.0/0", "unicast", "eth0")] };
	assert.deepEqual(isolation.networkGate({ ...clean(), ...out }, "none"), ["network: declared none, read back a route out: inet unicast 0.0.0.0/0 dev eth0"]);
	assert.deepEqual(isolation.networkGate({ ...clean(), ...out }, "open"), ["network: declared open, read back a route out: inet unicast 0.0.0.0/0 dev eth0"]);
	assert.deepEqual(isolation.networkGate({ ...clean(), ...out }, ALLOW), ["network: declared allow (3 hosts), read back a route out: inet unicast 0.0.0.0/0 dev eth0"]);
	assert.deepEqual(isolation.networkGate({ ...clean(), ...out }, { allow: ["example.com"] }), ["network: declared allow (1 host), read back a route out: inet unicast 0.0.0.0/0 dev eth0"]);
	for (const network of ["none", "open", ALLOW]) assert.deepEqual(isolation.networkGate(clean(), network), [], JSON.stringify(network));
	// Every one of none's words, byte for byte, as #4619 wrote them.
	assert.deepEqual(isolation.networkGate({ routes: null, routesError: "cannot dump", nameservers: undefined, dns: { listeners: [{ protocol: "udp", address: "127.0.0.53", port: 53 }], incomplete: ["/proc/net/udp: permission denied"] } }, "none"), [
		"network: declared none, and the routes could not be read (cannot dump), so no default route is proven absent",
		"network: declared none, and the probe reported no nameservers, so no resolver is proven unreachable",
		"network: declared none, read back a resolver it can reach: udp 127.0.0.53:53 listens on port 53",
		"network: declared none, and the port-53 listeners could not all be read (/proc/net/udp: permission denied), so no resolver is proven unreachable",
	]);
	assert.deepEqual(isolation.networkGate({ ...clean(), dns: undefined }, "open"), ["network: declared open, and the probe reported no port-53 listeners, so no resolver is proven unreachable"]);
	assert.deepEqual(isolation.networkGate({ ...clean(), dns: { listeners: [{ protocol: "tcp", address: "127.0.0.11", port: 53 }], incomplete: [] } }, ALLOW), [
		"network: declared allow (3 hosts), read back a resolver it can reach: tcp 127.0.0.11:53 listens on port 53 (resolv.conf names 127.0.0.53)",
	]);
});

test("networkGate: each rule holds under every form on its own, one finding in that form's words", () => {
	const faults = [
		["routes unread", { routes: null, routesError: "cannot dump" }, "and the routes could not be read (cannot dump), so no default route is proven absent"],
		["a default route through lo", { routes: [...LOOPBACK_ROUTES, route("inet", "0.0.0.0/0", "unicast", "lo")] }, "read back a route out: inet unicast 0.0.0.0/0 dev lo"],
		["a route on another interface", { routes: [...LOOPBACK_ROUTES, route("inet", "10.0.0.0/8", "unicast", "eth0")] }, "read back a route out: inet unicast 10.0.0.0/8 dev eth0"],
		["no nameservers", { nameservers: undefined }, "and the probe reported no nameservers, so no resolver is proven unreachable"],
		["no port-53 table", { dns: undefined }, "and the probe reported no port-53 listeners, so no resolver is proven unreachable"],
		["a port-53 listener", { dns: { listeners: [{ protocol: "udp", address: "127.0.0.53", port: 53 }], incomplete: [] } }, "read back a resolver it can reach: udp 127.0.0.53:53 listens on port 53 (resolv.conf names 127.0.0.53)"],
		["a port-53 table half read", { dns: { listeners: [], incomplete: ["/proc/net/tcp6: permission denied"] } }, "and the port-53 listeners could not all be read (/proc/net/tcp6: permission denied), so no resolver is proven unreachable"],
	];
	for (const [network, declared] of [["none", "none"], ["open", "open"], [ALLOW, "allow (3 hosts)"]]) {
		for (const [what, patch, words] of faults) {
			assert.deepEqual(isolation.networkGate({ ...clean(), ...patch }, network), [`network: declared ${declared}, ${words}`], `${declared}, ${what}`);
		}
	}
});

// --- the gate on create, under open and a list ---

test("create under open or a list runs the gate before it answers: the targetless probe first, its report the gate's, then the relay's probe; no tripwire", async () => {
	for (const [what, network] of FORMS) {
		const { provider, fake } = setup();
		const created = await create(provider, network);
		assert.equal(created.ok, true, `${what}: ${JSON.stringify(created.error)}`);
		assert.equal(created.value.tripwire, undefined, `${what}: open and a list try the outside addresses before create answers`);
		const all = probes(fake);
		assert.deepEqual(all[0].params.argv, ["/opt/agentrun/computerd", "probe"], `${what}: the gate's probe, with no target, first`);
		assert.equal(all.filter((one) => !connecting(one)).length, 1, `${what}: one gate probe`);
		const tried = all.filter(connecting);
		assert.equal(tried.length, 1, `${what}: the outside addresses and the relay, once`);
		assert.ok(tried[0].params.argv.includes(EGRESS_RELAY), `${what}: the relay is tried`);
		assert.equal(only(fake).deleted, false, what);
	}
});

test("a gate under open or a list that fails refuses create in words naming the form, deletes the computer, and tries no outside address", async () => {
	const cases = [
		["an IPv4 default route", { routes: [...LOOPBACK_ROUTES, route("inet", "0.0.0.0/0", "unicast", "eth0")] }, "read back a route out: inet unicast 0\\.0\\.0\\.0\\/0 dev eth0"],
		["an IPv6 default route", { routes: [...LOOPBACK_ROUTES, route("inet6", "::/0", "unicast", "eth0")] }, "read back a route out: inet6 unicast ::\\/0 dev eth0"],
		["a default route through lo", { routes: [...LOOPBACK_ROUTES, route("inet", "0.0.0.0/0", "unicast", "lo")] }, "read back a route out: inet unicast 0\\.0\\.0\\.0\\/0 dev lo"],
		["a route on another interface", { routes: [...LOOPBACK_ROUTES, route("inet", "10.0.0.0/8", "unicast", "eth0")] }, "read back a route out: inet unicast 10\\.0\\.0\\.0\\/8 dev eth0"],
		["a resolver listening", { dns: { listeners: [{ protocol: "udp", address: "127.0.0.53", port: 53 }], incomplete: [] } }, "read back a resolver it can reach: udp 127\\.0\\.0\\.53:53 listens on port 53"],
		["routes the probe could not dump", { routes: null }, "and the routes could not be read \\(cannot dump the inet routes over rtnetlink: operation not supported\\), so no default route is proven absent"],
		["no nameservers read", { nameservers: null }, "and the probe reported no nameservers, so no resolver is proven unreachable"],
		["no port-53 table read", { dns: null }, "and the probe reported no port-53 listeners, so no resolver is proven unreachable"],
		["port-53 listeners not all read", { dns: { listeners: [], incomplete: ["/proc/net/udp6: permission denied"] } }, "and the port-53 listeners could not all be read \\(\\/proc\\/net\\/udp6: permission denied\\)"],
		["a probe that reports none of it", { probe: "no-gate" }, "and the routes could not be read \\(the probe reported no routes\\)"],
	];
	for (const [form, network, declared] of FORMS) {
		for (const [what, box, words] of cases) {
			const { provider, fake } = setup({ box, lingers: { reads: 1, lists: 1 } });
			const refused = await create(provider, network);
			const label = `${form}, ${what}`;
			assert.equal(refused.error?.code, "refused", `${label}: ${JSON.stringify(refused)}`);
			assert.match(refused.error.message, /it did not match its spec: /, label);
			assert.match(refused.error.message, new RegExp(`network: declared ${declared}, ${words}`), label);
			assert.match(refused.error.message, /was deleted/, label);
			assert.equal(only(fake).deleted, true, label);
			assert.equal(probes(fake).filter(connecting).length, 0, `${label}: no outside address tried, the relay neither`);
		}
	}
});

test("a gate under open or a list passes the routes that drop what they are given and a nameserver nothing answers for", async () => {
	const dropping = [...LOOPBACK_ROUTES, route("inet", "0.0.0.0/0", "unreachable", ""), route("inet6", "::/0", "unreachable", "lo"), route("inet", "10.0.0.0/8", "prohibit", "eth0")];
	for (const [what, network] of FORMS) {
		const { provider } = setup({ box: { routes: dropping, nameservers: ["172.21.0.1", "1.1.1.1", "8.8.8.8"] } });
		const created = await create(provider, network);
		assert.equal(created.ok, true, `${what}: ${JSON.stringify(created.error)}`);
	}
});
