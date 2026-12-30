// The outbound rule of an Archil sandbox that may reach a list of hosts and nothing else (docs.archil.com, the sandbox
// firewall). Archil holds it outside the sandbox, so a program that is root in there can't change it. For HTTPS it reads the
// name in the TLS handshake and passes the connection on still encrypted.
//
// Every TCP connection a program in there opens, to any address and port, is taken by Archil, which then reads the name.
// For a listed name it opens a connection of its own, to an address it looked up; any other it closes (live, 12-29). So a
// connect() that succeeds in such a sandbox proves nothing, only an answer from the other side does, and the address the
// program asked for is ignored.
import type { SdkNetwork, SdkRule } from "./archil-sdk.js";
import { parseAllow } from "./docker/egress-proxy.js";
import { HostError } from "./host.js";

/**
 * Two public resolvers. A rule that allows any name lets the sandbox reach their DNS too (seen live), and whoever may ask a
 * resolver for any name can send anything out in the names. Archil's deny wins over its allow.
 */
const RESOLVERS = ["8.8.8.8/32", "1.1.1.1/32"];

/** The rule that lets out these hosts alone. A list with no host, or an entry that is not one exact name, is refused in words. */
export function onlyHosts(hosts: readonly string[]): Required<SdkRule> {
	let names: string[];
	try {
		names = parseAllow(hosts);
	} catch (error) {
		throw new HostError("invalid", (error as Error).message);
	}
	if (names.length === 0) throw new HostError("invalid", "the hosts a sandbox may reach are a list of one or more");
	const wide = names.find((name) => name.startsWith("*.") || name.includes("/"));
	if (wide !== undefined) throw new HostError("invalid", `the hosts a sandbox may reach are exact names, not ${JSON.stringify(wide)}`);
	return { default: "deny", allow: names, deny: [...RESOLVERS] };
}

/**
 * Whether what Archil answers is this rule: its default and both its lists, each entry as it was sent, in any order. A field
 * this file does not know could open something, so an answer that has one is not this rule.
 */
export function readsAs(network: SdkNetwork | undefined, rule: Required<SdkRule>): boolean {
	const { egress, ...others } = network ?? {};
	if (egress === undefined || egress === null || typeof egress !== "object") return false;
	const { default: fallback, allow, deny, ...unknown } = egress;
	const same = (read: unknown, sent: string[]) => Array.isArray(read) && read.length === sent.length && sent.every((entry) => read.includes(entry));
	const nothing = (value: unknown) => value === undefined || value === null || (Array.isArray(value) && value.length === 0);
	return fallback === rule.default && same(allow, rule.allow) && same(deny, rule.deny) && [...Object.values(others), ...Object.values(unknown)].every(nothing);
}
