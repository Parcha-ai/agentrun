// A hosted computer's network, as the shared adapter (./provider.ts) makes, records and reads it back. Its programs run
// in a network of their own whose loopback alone is up (isolation.ts), so "none" holds by itself. "open" and a host list
// go through one egress proxy per computer that init, still root and in the machine's own network, starts before it
// leaves it (`computerd init --own-network --network <form>`, daemon/internal/egress): the proxy runs as nobody, listens
// on a Unix socket only root and the tool user's group reach, and goes to the public internet alone, so the vendor's
// agent, metadata, the machine's own addresses and every private range stay out of reach; with a list, to its hosts
// alone, refused before any lookup. Init relays the programs' loopback port 3128 to it and tells them it is their proxy.
// The machine itself gets the vendor's egress for it. The form is recorded in a label, written to the policy file init
// leaves beside the socket, and both are read back.
import { ATTACH_EGRESS_ENV, IPV4_PORT } from "../attach.js";
import type { EgressReach } from "../host.js";
import { allowOf, MAX_ALLOW } from "../docker/egress.js";
import { LISTED_PORTS } from "../docker/egress-proxy.js";
import { COMPUTER_LABEL, DAEMON_IN_COMPUTER } from "../drift.js";
import type { AllowCapability, NetworkForm, NetworkPolicy, NetworkSpec } from "../provider.js";

/** The label a computer whose network is open or a list carries: its form, as init was given it. None carries none. */
export const NETWORK_LABEL = `${COMPUTER_LABEL}.network`;
/** "1" on a machine whose vendor holds it to its list too (NetworkSpec's vendor): a retry of its request that asks the
 *  vendor to hold it is refused unless the machine carries it (provider.ts #labelDiffer). */
export const VENDOR_LABEL = `${COMPUTER_LABEL}.vendor`;

const EGRESS_DIR = `${DAEMON_IN_COMPUTER.slice(0, DAEMON_IN_COMPUTER.lastIndexOf("/"))}/egress`;
/** Where init's proxy listens, and where it writes the form it serves (daemon/internal/egress/serve.go). */
export const EGRESS_PROXY_SOCKET = `${EGRESS_DIR}/egress.sock`;
export const EGRESS_POLICY = `${EGRESS_DIR}/policy`;
/** The uid and gid init's proxy runs as, nobody (serve.go ProxyUser): no computer's user under open or a list may be it. */
export const EGRESS_PROXY_USER = 65534;
/** Init's relay on its programs' own loopback, which carries each connection to the proxy (daemon/internal/egress). */
export const EGRESS_RELAY = "127.0.0.1:3128"; // key-gate: loopback-rule the computer's own loopback, where init's egress relay listens

/** What a hosted list may hold: Docker's bounds, ports 80 and 443, names and CIDRs together. */
export const HOSTED_ALLOW: AllowCapability = {
	domains: { max: MAX_ALLOW, ports: [...LISTED_PORTS] },
	cidrs: { max: MAX_ALLOW, ports: [...LISTED_PORTS] },
	mixed: true,
};

/** A network spec as init's --network takes it: "" for none, "open", or "allow:" and the list, normalized. */
export function networkFormOf(network: NetworkSpec): string {
	if (network === "none") return "";
	if (network === "open") return "open";
	const allow = allowOf(network.allow);
	if ("problem" in allow) throw new Error(allow.problem);
	return `allow:${allow.list.join(",")}`;
}

/** A form, as a label or the policy file holds it, as a network policy: none for no form; anything else in words. */
export function networkOfForm(form: string | undefined): NetworkPolicy {
	if (form === undefined || form === "") return "none";
	if (form === "open") return "open";
	if (form.startsWith("allow:")) {
		const allow = allowOf(form.slice("allow:".length).split(","));
		if (!("problem" in allow) && `allow:${allow.list.join(",")}` === form) return { allow: allow.list };
	}
	return { other: `the network ${JSON.stringify(form.slice(0, 200))}, which this provider never makes` };
}

const FORM_WORDS: Record<NetworkForm, string> = { none: "none", open: "open", allow: "a list ({ allow: [names or CIDRs] })" };

/** The forms as a choice in words: "none", "none or open", "none, open or a list (...)". */
const choices = (forms: readonly NetworkForm[]) => {
	const words = forms.map((form) => FORM_WORDS[form]);
	return words.length <= 1 ? (words[0] ?? "none") : `${words.slice(0, -1).join(", ")} or ${words.at(-1)}`;
};

/**
 * Why a spec's network is refused by a provider (label) that declares forms, in plain words naming it and the choices;
 * undefined when it is taken. A form the provider does not declare is refused, never widened or narrowed to another.
 */
export function networkRefusal(label: string, forms: readonly NetworkForm[], network: unknown): string | undefined {
	if (network === "none") return forms.includes("none") ? undefined : `${label} can't run with no network; choose ${choices(forms)}`;
	if (network === "open") return forms.includes("open") ? undefined : `${label} can't open the network; choose ${choices(forms)}`;
	if (typeof network === "object" && network !== null && !Array.isArray(network) && "allow" in network) {
		if (!forms.includes("allow")) return `${label} can't limit the network to a list; choose ${choices(forms)}`;
		const allow = allowOf((network as { allow: unknown }).allow, `${label}'s allowlist`);
		if ("problem" in allow) return allow.problem;
		const vendor = (network as { vendor?: unknown }).vendor;
		return vendor === undefined || vendor === true ? undefined : `a list's vendor is true (the vendor's own network holds the machine to it too) or left out, not ${JSON.stringify(vendor)}`;
	}
	return `network is required: ${choices(forms)}`;
}

/** Whether a spec's network goes out through the proxy: open, or a list. */
export const throughProxy = (network: unknown): boolean => network === "open" || (typeof network === "object" && network !== null && "allow" in network);

/** Whether a spec's network is a list the vendor's own network holds the machine to as well as init's proxy holding its
 *  tools to it (NetworkSpec's `vendor`). */
export const vendorHeld = (network: unknown): network is { allow: string[]; vendor: true } =>
	typeof network === "object" && network !== null && "allow" in network && (network as { vendor?: unknown }).vendor === true;

/** The most host names a list the vendor holds too may have, the server's own among them: Daytona's limit on a
 *  sandbox's domainAllowList, the least of the vendors that keep one. */
export const VENDOR_LIST_MAX = 100;

/** A list's entries as init's proxy holds them (allowOf: lower case, no trailing dot, no repeats), or why it is none. */
export const listOf = (allow: unknown): { list: string[] } | { problem: string } => allowOf(allow);

/** A DNS name a vendor's host list takes: dotted labels of letters, digits and hyphens, the last starting with a letter,
 *  so no IP address is one. */
export const DNS_NAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Where a dial machine whose tools have no network reaches out (MachineRequest.egressOnly), from its boot env: the relay
 * it dials through (AGENTRUN_ATTACH_EGRESS) as a /32; else the host names of the URLs it fetches its daemon from and
 * dials (AGENTRUN_DAEMON_URL, AGENTRUN_ATTACH_URL), each TLS on port 443 (https, wss) and a DNS name, which is what a
 * vendor's host list holds (Render's holds https alone). Anything else is `unlisted`, saying why.
 */
export function dialReachOf(env: Readonly<Record<string, string>>): EgressReach {
	const relay = env[ATTACH_EGRESS_ENV];
	if (relay !== undefined && relay !== "") return IPV4_PORT.test(relay) ? { cidrs: [`${relay.slice(0, relay.lastIndexOf(":"))}/32`] } : { unlisted: "its relay is no <IPv4>:<port>" };
	const domains = new Set<string>();
	for (const name of ["AGENTRUN_DAEMON_URL", "AGENTRUN_ATTACH_URL"] as const) {
		const given = env[name];
		if (given === undefined || given === "") continue;
		let url: URL;
		try {
			url = new URL(given);
		} catch {
			return { unlisted: `${name} is no URL` };
		}
		if ((url.protocol !== "https:" && url.protocol !== "wss:") || (url.port !== "" && url.port !== "443")) return { unlisted: `${name} is not https or wss on port 443` };
		const host = url.hostname.toLowerCase();
		if (!DNS_NAME.test(host)) return { unlisted: `${name} names no DNS host` };
		domains.add(host);
	}
	return domains.size > 0 ? { domains: [...domains] } : { unlisted: "its boot env names no URL" };
}

/**
 * Reads a public egress, `<IPv4>:<port>` such as 192.0.2.40:8443: the operator's address that a computer's egress proxy
 * opens a tunnel to port 443 to (an HTTP or SOCKS5 CONNECT) once every check has passed, in place of the checked public
 * address, carrying the program's bytes unchanged, so the TLS ClientHello names the host for the operator's gate to
 * admit; the proxy carries the tunnel only when that server name is the host its checks passed. Plain HTTP and every
 * other port dial the checked address. For a vendor whose machines reach only addresses
 * the operator allows. computerd's --public-egress holds it to the same shape. Anything else throws, in words.
 */
export function publicEgressOf(text: string): string {
	if (!IPV4_PORT.test(text)) throw new Error(`the public egress is <IPv4>:<port>, such as 192.0.2.40:8443, a port from 1 to 65535; not ${JSON.stringify(text)}`);
	return text;
}
