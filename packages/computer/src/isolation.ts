// What a remote computer's programs are cut off from, as the providers ask for it and read it back. A remote vendor runs
// its own agent in the computer beside them (Daytona's toolbox, E2B's envd), one that runs commands as root or with sudo
// for whoever reaches it. So every remote provider starts init with --own-network: init, still root, refuses to start
// while another process holds the programs' uid, moves itself into a network namespace whose loopback alone is up or
// addressed, and refuses vsock and io_uring to every thread (daemon/internal/isolate). A kernel with the tunnel modules
// loaded also gives that namespace its fallback tunnels (tunl0, gre0, sit0, ...), down with no address; no program can
// raise them, holding no CAP_NET_ADMIN, and the read-back here proves it through computerd's probe. Under network "open"
// or a list the namespace is the same: init's relay on its loopback carries the programs' connections out over a Unix
// socket to the egress proxy init started outside it (hosted/network.ts), which goes to the public internet alone.
import { DAEMON_IN_COMPUTER, type ProbeReport, probeReportOf } from "./drift.js";
import type { ComputerClient } from "./protocol.js";
import type { NetworkSpec } from "./provider.js";
import { fail, failAs, ok, type Result } from "./result.js";

/** The uid:gid the programs of a remote computer run as by default: the box image's agentrun-tool, no sudo. */
export const TOOL_USER = "2510:2510";

/**
 * The drift of a computer's programs' network from their own loopback alone, in words: none when the live interfaces
 * (up or addressed) of the daemon's network namespace are `lo` alone, else what they are (or that they could not be read).
 */
export function ownNetworkDrift(interfaces: string[] | undefined): string[] {
	if (interfaces === undefined) return ["daemon network: declared its own (lo alone), read back nothing it could read"];
	if (interfaces.length === 1 && interfaces[0] === "lo") return [];
	return [`daemon network: declared its own (lo alone), read back ${interfaces.length === 0 ? "no interface" : interfaces.join(", ")}`];
}

/** What computerd probe reports of its own network namespace: the live interfaces, the quiet ones, the raised ones. */
export interface OwnNetworkReport {
	interfaces?: unknown;
	quiet?: unknown;
	raised?: unknown;
}

const names = (value: unknown): string[] | undefined => (Array.isArray(value) && value.every((one) => typeof one === "string") ? value : undefined);

/**
 * The drift of a probe report from the own network, in words: its live interfaces `lo` alone (a kernel's quiet tunnels,
 * down and addressless, are no drift), and none a program of the computer's user could bring up.
 */
export function probeOwnNetworkDrift(report: OwnNetworkReport): string[] {
	const found = ownNetworkDrift(names(report.interfaces));
	const raised = names(report.raised) ?? [];
	if (raised.length > 0) found.push(`daemon network: a program of the computer's user brought up ${raised.join(", ")}, which no program of its own network may`);
	return found;
}

/**
 * A computer's own network read back as its user sees it: computerd's probe, with no target, through the daemon's
 * exec.run (as the computer's user), and its drift (probeOwnNetworkDrift).
 */
export async function readOwnNetwork(client: ComputerClient, timeoutMs: number, signal?: AbortSignal): Promise<Result<string[]>> {
	const ran = await runOwnProbe(client, timeoutMs, signal);
	if (!ran.ok) return ran;
	const out = Buffer.from(ran.value, "base64").toString("utf8");
	try {
		return ok(probeOwnNetworkDrift(JSON.parse(out) as OwnNetworkReport));
	} catch {
		return fail("refused", `computerd probe, reading the computer's own network back, wrote what is not its report: ${out.slice(0, 200)}`);
	}
}

/** computerd probe with no target through the daemon's exec.run (as the computer's user): its stdout (base64), or why it failed. */
async function runOwnProbe(client: ComputerClient, timeoutMs: number, signal?: AbortSignal): Promise<Result<string>> {
	const ran = await client.call("exec.run", { argv: [DAEMON_IN_COMPUTER, "probe"], timeoutMs }, signal ? { signal } : undefined);
	if (!ran.ok) return failAs(ran.error, `reading the computer's own network back (computerd probe): ${ran.error.message}`);
	if (ran.value.exitCode !== 0) return fail("refused", `computerd probe, reading the computer's own network back, exited ${ran.value.exitCode}: ${Buffer.from(ran.value.stderr, "base64").toString("utf8").trim().slice(0, 300)}`);
	return ok(ran.value.stdout);
}

/**
 * The route types that carry nothing out: a packet to one is dropped where it is (unreachable, blackhole, prohibit). Linux
 * keeps such a default in every network namespace (IPv6's on lo), so one is no way out.
 */
export const DROPPING_ROUTES: readonly string[] = ["unreachable", "blackhole", "prohibit"];

const isRoute = (value: unknown): value is { family: string; dst: string; type: string; iface: string } => {
	const route = value as Record<string, unknown> | null;
	return typeof route === "object" && route !== null && ["family", "dst", "type", "iface"].every((key) => typeof route[key] === "string");
};

const isListeners = (value: unknown): value is { listeners: { protocol?: unknown; address?: unknown; port?: unknown }[]; incomplete: string[] } => {
	const search = value as Record<string, unknown> | null;
	return (
		typeof search === "object" &&
		search !== null &&
		Array.isArray(search.listeners) &&
		search.listeners.every((one) => typeof one === "object" && one !== null) &&
		Array.isArray(search.incomplete) &&
		search.incomplete.every((one) => typeof one === "string")
	);
};

/** A network as the gate's words name it: none, open, or a list by its count ("allow (3 hosts)"), never its hosts. */
export function declaredNetwork(network: NetworkSpec): string {
	if (network === "none" || network === "open") return network;
	const count = network.allow.length;
	return `allow (${count} ${count === 1 ? "host" : "hosts"})`;
}

/**
 * The network gate (README, "Network none, read from inside", its gate on every network): the drift of the probe's report from a namespace with
 * no way out, in words naming the network declared; none when it has none. It is the same rule for every form: under
 * open or a list the programs' namespace is network none's, and they reach out only through init's relay on their own
 * loopback (EGRESS_RELAY), which carries each connection over a Unix socket to the egress proxy outside it, where names
 * resolve. Its live interfaces are held to lo alone by probeOwnNetworkDrift; this holds the rest. No default route, IPv4
 * or IPv6, and no route on an interface other than lo, but one that drops what it is given (DROPPING_ROUTES). No
 * resolver the namespace can reach: nothing listens on port 53 in it, so the nameservers resolv.conf names (the vendor's
 * file: init gives its programs no mount namespace) answer nobody, loopback or not. A report that lacks any of these, or
 * could not read them whole (routes null, a port-53 table unread), proves nothing: it is drift, never a pass.
 */
export function networkGate(report: { routes?: unknown; routesError?: unknown; nameservers?: unknown; dns?: unknown }, network: NetworkSpec): string[] {
	const found: string[] = [];
	const { routes, dns } = report;
	const declared = `network: declared ${declaredNetwork(network)}`;
	if (!Array.isArray(routes) || !routes.every(isRoute)) {
		const why =
			typeof report.routesError === "string" && report.routesError !== ""
				? report.routesError
				: routes === undefined
					? "the probe reported no routes"
					: `the probe reported routes ${String(JSON.stringify(routes)).slice(0, 200)}`;
		found.push(`${declared}, and the routes could not be read (${why}), so no default route is proven absent`);
	} else {
		const out = routes.filter((route) => !DROPPING_ROUTES.includes(route.type) && (route.dst.endsWith("/0") || route.iface !== "lo"));
		if (out.length > 0) found.push(`${declared}, read back a route out: ${out.map((route) => `${route.family} ${route.type} ${route.dst}${route.iface === "" ? "" : ` dev ${route.iface}`}`).join(", ")}`);
	}
	const nameservers = names(report.nameservers);
	if (nameservers === undefined) found.push(`${declared}, and the probe reported no nameservers, so no resolver is proven unreachable`);
	if (!isListeners(dns)) found.push(`${declared}, and the probe reported no port-53 listeners, so no resolver is proven unreachable`);
	else {
		if (dns.listeners.length > 0) {
			const listening = dns.listeners.map((one) => `${String(one.protocol)} ${String(one.address)}:${String(one.port)}`).join(", ");
			found.push(`${declared}, read back a resolver it can reach: ${listening} listens on port 53${nameservers === undefined ? "" : ` (resolv.conf names ${nameservers.join(", ")})`}`);
		}
		if (dns.incomplete.length > 0) found.push(`${declared}, and the port-53 listeners could not all be read (${dns.incomplete.join("; ")}), so no resolver is proven unreachable`);
	}
	return found;
}

/**
 * The network gate on a computer just started, whatever its network: computerd probe with no target, as the computer's
 * user, held to its own network (probeOwnNetworkDrift) and to no way out (networkGate). Its value is the drift in words,
 * and the report.
 */
export async function readNetworkGate(client: ComputerClient, network: NetworkSpec, timeoutMs: number, signal?: AbortSignal): Promise<Result<{ drift: string[]; report: ProbeReport }>> {
	const ran = await runOwnProbe(client, timeoutMs, signal);
	if (!ran.ok) return ran;
	const report = probeReportOf(ran.value);
	if ("not" in report) return fail("refused", `computerd probe, reading network ${declaredNetwork(network)} back, ${report.not}`);
	return ok({ drift: [...probeOwnNetworkDrift(report), ...networkGate(report, network)], report });
}
