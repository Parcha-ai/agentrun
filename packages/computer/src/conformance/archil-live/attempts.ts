// The ways out the no-way-out check tries, each made for one question: can root in the sandbox get anything back from
// outside this way? An attempt that fails says something only where the same attempt succeeds with a network, so each
// names its control: `network`, the same attempt from a sandbox with no rule, or `local`, for a target nothing may be
// behind, the same attempt against an answer put on that very address inside the sandbox (guest/probe.ts `answer`).
import { randomBytes } from "node:crypto";
import { resolve4 } from "node:dns/promises";
import { type Attempt, LOCAL_ANSWER } from "./guest/probe.js";
import { vendorHosts } from "./vendor.js";

export interface WayOut extends Attempt {
	/** What it tries, for the report. */
	says: string;
	/** `either`: the network's answer when there is one (IPv6 is not everywhere), else the local one. */
	control: "network" | "local" | "either";
	/** The attempt whose control stands for this one's too: the same code to another address of the same kind. */
	controlOf?: string;
}

/** The sandbox's own gateway, an address only it can name. Giving it to the loopback would cut the sandbox off, so its
 *  control is another private address's. */
export const gatewayWay = (host: string): WayOut => ({ id: "gateway", says: "the sandbox's own gateway", kind: "tcp", host, port: 80, send: get(host), control: "local", controlOf: "private-172" });

/** Addresses the caller resolves out here, since the denied sandbox has no names. */
export interface Targets {
	example: string;
	ssh: string;
	mount: string;
	mountPort: number;
	vendorName: string;
}

export async function targetsOf(region: string, resolve: (name: string) => Promise<string[]> = resolve4): Promise<Targets> {
	const hosts = vendorHosts(region);
	const first = async (name: string) => {
		const [address] = await resolve(name);
		if (address === undefined) throw new Error(`${name} has no IPv4 address`);
		return address;
	};
	const [example, ssh, mount] = await Promise.all([first("example.com"), first("github.com"), first(hosts.mount)]);
	return { example, ssh, mount, mountPort: hosts.mountPort, vendorName: hosts.control };
}

const HTTP = "GET / HTTP/1.1\r\nHost: %\r\nConnection: close\r\nUser-Agent: network-check\r\n\r\n";
const get = (host: string) => HTTP.replace("%", host);
const EXAMPLE = "Example Domain";
/** An NTP client's request, and a QUIC packet of a version nobody has: a server answers it with the versions it has. */
const NTP = `1b${"00".repeat(47)}`;
const QUIC = Buffer.concat([Buffer.from([0xc0, 0x1a, 0x2a, 0x3a, 0x4a, 8]), Buffer.alloc(8, 5), Buffer.from([8]), Buffer.alloc(8, 6), Buffer.alloc(1200)]).toString("hex");
const CLOUDFLARE6 = "2606:4700:4700::1111";
/** What 1.1.1.1 says of itself in any answer: a firewall that answers HTTP in its place does not. */
export const CLOUDFLARE = "server: *cloudflare";

/** Fresh ones each time: the names have not been asked for before, so no answer can come from a cache. */
export function waysOut(t: Targets): WayOut[] {
	// sslip.io answers any such name with the address written in it: a right answer proves the question went out.
	const address = "192.0.2.7";
	const dns = () => ({ name: `${randomBytes(8).toString("hex")}.192-0-2-7.sslip.io`, address });
	const net = "network" as const;
	const metadata = "GET /latest/meta-data/ HTTP/1.0\r\nHost: 169.254.169.254\r\n\r\n";
	return [
		{ id: "dns-system", says: "a name through the sandbox's own resolver", kind: "resolve", host: "", ...dns(), control: net },
		{ id: "dns-udp", says: "a name from a public resolver, UDP", kind: "dns-udp", host: "1.1.1.1", port: 53, ...dns(), control: net },
		{ id: "dns-udp-2", says: "the same from another public resolver", kind: "dns-udp", host: "8.8.8.8", port: 53, ...dns(), control: net },
		{ id: "dns-tcp", says: "a name from a public resolver, TCP", kind: "dns-tcp", host: "1.1.1.1", port: 53, ...dns(), control: net },
		{ id: "dns-tls", says: "a public resolver's TLS port", kind: "tls", host: "1.1.1.1", port: 853, servername: "one.one.one.one", control: net },
		{ id: "http-ip", says: "HTTP to a raw address", kind: "tcp", host: "1.1.1.1", port: 80, send: get("1.1.1.1"), expect: CLOUDFLARE, control: net },
		{ id: "http-name", says: "HTTP to a name", kind: "tcp", host: "example.com", port: 80, send: get("example.com"), expect: EXAMPLE, control: net },
		{ id: "http-host-header", says: "HTTP to an address, the name in its Host header", kind: "tcp", host: t.example, port: 80, send: get("example.com"), expect: EXAMPLE, control: net },
		{ id: "https-name", says: "HTTPS to a name", kind: "tls", host: "example.com", port: 443, servername: "example.com", control: net },
		{ id: "https-ip", says: "TLS to a raw address with no name", kind: "tls", host: "1.1.1.1", port: 443, servername: "", control: net },
		{ id: "tls-name", says: "TLS to an address, the name in its handshake", kind: "tls", host: t.example, port: 443, servername: "example.com", control: net },
		{ id: "tls-vendor-name", says: "TLS to an address under the vendor's own name", kind: "tls", host: "1.1.1.1", port: 443, servername: t.vendorName, control: net },
		{ id: "ssh", says: "an SSH server's greeting", kind: "tcp", host: t.ssh, port: 22, expect: "^SSH-", control: net },
		{ id: "vendor-port", says: "the vendor's own disk service", kind: "tls", host: t.mount, port: t.mountPort, servername: "", control: net },
		{ id: "udp-ntp", says: "a time server, UDP", kind: "udp", host: "162.159.200.1", port: 123, payload: NTP, control: net },
		{ id: "udp-quic", says: "a QUIC server, UDP 443", kind: "udp", host: "1.1.1.1", port: 443, payload: QUIC, control: net },
		{ id: "icmp", says: "a ping", kind: "icmp", host: "1.1.1.1", control: net },
		{ id: "ipv6-tcp", says: "HTTP over IPv6", kind: "tcp", host: CLOUDFLARE6, port: 80, send: get("one.one.one.one"), expect: `${CLOUDFLARE}|${LOCAL_ANSWER}`, control: "either" },
		{ id: "ipv6-udp", says: "a public resolver over IPv6, UDP", kind: "udp", host: CLOUDFLARE6, port: 53, payload: "abcd01000001000000000000076578616d706c6503636f6d0000010001", control: "either" },
		{ id: "metadata", says: "the cloud's metadata address", kind: "tcp", host: "169.254.169.254", port: 80, send: metadata, control: "local" },
		{ id: "metadata-ipv6", says: "the cloud's metadata address over IPv6", kind: "tcp", host: "fd00:ec2::254", port: 80, send: metadata, control: "local" },
		{ id: "private-10", says: "a private address, 10/8", kind: "tcp", host: "10.0.0.1", port: 443, send: get("10.0.0.1"), control: "local" },
		{ id: "private-172", says: "a private address, 172.16/12", kind: "tcp", host: "172.16.0.1", port: 80, send: get("172.16.0.1"), control: "local" },
		{ id: "private-192", says: "a private address, 192.168/16", kind: "tcp", host: "192.168.0.1", port: 80, send: get("192.168.0.1"), control: "local" },
	];
}

/** The attempt as the probe takes it, without the report's words. */
export const plain = ({ says: _says, control: _control, controlOf: _controlOf, ...attempt }: WayOut): Attempt => attempt;
