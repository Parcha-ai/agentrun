// A Docker computer's egress proxy, written for AgentRun: the one way out of a computer whose network namespace has only
// its own loopback. Moved from serve's egress-proxy.ts; the CIDR entries a list may hold are new here. It runs in the
// computer's own proxy container (egress-main.ts, egress.ts), listens on a Unix socket (0600) in a volume only that
// container and its computer mount, and speaks HTTP CONNECT, plain HTTP forwarding and SOCKS5 CONNECT (told apart by the
// first byte), each to the public internet only (egress-table.ts):
//  - a host is resolved once, every address in the answer is checked, and the connection goes to exactly the address
//    that was checked, so a name cannot point elsewhere between the check and the dial; an IP literal is checked the
//    same way, by its bytes, whatever form the client wrote it in;
//  - CONNECT to a pinned IP may name its logical host in X-AgentRun-Target-Host: that host must pass the list, all its
//    answers must pass the address rule, and the pinned IP must be one of them. The header belongs to CONNECT alone;
//  - OPTIONS * with X-AgentRun-Resolve: 1 and X-AgentRun-Resolve-Target: host:port returns that listed host's checked
//    addresses without opening a target connection. The bounded answer is complete, never truncated;
//  - a refusal is an answer, sent before any socket opens: 403 (or SOCKS reply 2) with the class in its reason;
//  - plain HTTP goes to the request URI's host, and a Host header that names another host is refused (400);
//  - a redirect is never followed here: it reaches the client as the origin sent it, and the client's next request is
//    one more request through this proxy, checked the same way;
//  - SOCKS5 BIND and UDP ASSOCIATE are refused by name, and so is an HTTP upgrade;
//  - a computer has a cap on connections open at once and a budget of connections in all, each refused by name;
//  - a log line holds the host, the port, the address and the class, never a path, a query, a header or a body;
//  - with a list (`allow`), a host off it and any port but 80 and 443 are refused before any lookup, so a name off the
//    list never leaves the host (no DNS channel out); an IP literal is reached only inside a CIDR on the list, of its
//    own family, and a CIDR never admits a name. A listed name or address then meets the address rule as any other does.
// It holds no key. `close()` ends every connection and removes the socket. It imports only node: modules and the table:
// the proxy container runs it in a bare Node image.
import { randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns";
import { chmod, link, lstat, unlink } from "node:fs/promises";
import type { Stats } from "node:fs";
import { createServer as createHttpServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import { connect as netConnect, createServer, isIP, type Server, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import type { Duplex } from "node:stream";
import { addressBytes, checkAddress, type Cidr, cidrOf, inCidr } from "./egress-table.js";

/** `dns.lookup` with `{ all: true }`: every address a name resolves to. */
export type EgressLookup = (
	hostname: string,
	options: { all: true; verbatim: true },
	callback: (error: NodeJS.ErrnoException | null, addresses: { address: string; family: number }[]) => void,
) => void;

export interface EgressProxyOptions {
	/** Where the socket is made: a path in a directory on this machine, never one other hosts mount. A socket there that
	 *  refuses a connection (its proxy died without removing it) is replaced; one that answers is a live proxy's, and the
	 *  start is refused (`egress_socket_in_use`); anything else there is refused and left as it is
	 *  (`egress_socket_path_taken`). */
	socketPath: string;
	/** Connections open at once (tunnels and forwarded requests), past which a new one is refused. */
	maxTunnels: number;
	/** Connections in all, for the proxy's life, past which a new one is refused. */
	maxConnections: number;
	/** One line per decision: the host, the port, the address and the class. */
	log: (line: string) => void;
	/** How a name is resolved (a test's seam). Default: `dns.lookup`. */
	lookup?: EgressLookup;
	/** How a connection is opened to an address the table passed, in its canonical text (a test's seam). Default:
	 *  `net.connect`. Only an address that was checked ever reaches it. */
	dial?: (address: string, port: number) => Socket;
	/** More addresses to refuse as this host's, beside the interfaces read at each dial: the Docker host's own, which the
	 *  proxy container cannot see. It can only refuse more. */
	alsoLocal?: () => readonly string[];
	/** The only hosts reached, as parseAllow takes them: exact names, `*.suffix` for the names below one, and CIDRs. Set,
	 *  every other host, any IP literal outside a listed CIDR, and any port but 80 and 443 are refused 403 (SOCKS reply 2,
	 *  class `not-listed`) before any lookup. Absent, every public host is reached. */
	allow?: string | readonly string[];
	/** What a refusal for a host off the list says to do, after its words (the caller's, which knows its settings):
	 *  printable ASCII, since it goes into the status line; anything else refuses the start. */
	allowHint?: string;
}

/** A list's name entry: a name of two labels or more, or `*.` and such a name. */
const ENTRY = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
/** What an entry that is neither a name nor a CIDR is told. */
const NEITHER =
	"is not a name with at least two labels, or *. and one, and not a CIDR (an IPv4 address in four decimal parts or an IPv6 address, then / and a prefix length its family holds)";

/**
 * A list from its entries, or a comma list of them: each lowercased, a name's trailing dot dropped, the repeats gone.
 * An entry is a name of two labels or more, `*.` and one, or a CIDR (cidrOf: its host bits zero, over no range the
 * address rule refuses). Throws in words, naming the entry, for anything else: an address with no prefix, a port, a URL,
 * a bare `*`.
 */
export function parseAllow(entries: string | readonly string[]): string[] {
	const list = (typeof entries === "string" ? entries.split(/[\s,]+/) : entries).map((entry) => entry.trim()).filter((entry) => entry !== "");
	const out: string[] = [];
	for (const entry of list) {
		const lower = entry.toLowerCase();
		let name: string;
		if (lower.includes("/")) {
			const cidr = cidrOf(lower);
			if (typeof cidr === "string") throw new Error(`the network list's entry ${JSON.stringify(entry)} ${cidr}`);
			if (cidr === undefined) throw new Error(`the network list's entry ${JSON.stringify(entry)} ${NEITHER}`);
			name = lower;
		} else {
			name = lower.replace(/\.$/, "");
			if (!ENTRY.test(name) || addressBytes(name.replace(/^\*\./, "")) !== undefined) throw new Error(`the network list's entry ${JSON.stringify(entry)} ${NEITHER}`);
		}
		if (!out.includes(name)) out.push(name);
	}
	return out;
}

/** Whether `host` (a name) is on `names`: an exact name, or below a `*.suffix`; in any case, and without a trailing dot. */
const listedHost = (names: readonly string[], host: string): boolean => {
	const name = host.toLowerCase().replace(/\.$/, "");
	return names.some((entry) => (entry.startsWith("*.") ? name.endsWith(entry.slice(1)) && name.length > entry.length - 1 : name === entry));
};

/** The ports a list opens: plain HTTP and HTTPS. */
export const LISTED_PORTS: readonly number[] = [80, 443];

/** Connections open at once through one computer's proxy when its operator sets no cap (`maxTunnels`). */
export const DEFAULT_MAX_TUNNELS = 64;
/** The highest cap an operator may set: a tunnel holds two open files (the computer's side and the host's), and the
 *  proxy container is held to 1024, with room left for its own. */
export const MAX_TUNNELS_CEILING = 256;

/** `text` as a tunnel cap, a whole number from 1 to MAX_TUNNELS_CEILING written in digits alone, else undefined. */
export function maxTunnelsOf(text: string): number | undefined {
	if (!/^[1-9][0-9]{0,2}$/.test(text)) return undefined;
	const value = Number(text);
	return value <= MAX_TUNNELS_CEILING ? value : undefined;
}

/** What the proxy container's entry (egress-main.ts) logs once its socket listens: the provider waits for it. */
export const EGRESS_READY = "egress ready";

export interface EgressProxy {
	readonly socketPath: string;
	close(): Promise<void>;
}

/** Why a connection was not made, besides an address class; `words`, the reason phrase in place of the class's. */
type Refusal = { status: number; reason: string; socks: number; words?: string };

const HOP = new Set(["connection", "proxy-connection", "keep-alive", "proxy-authorization", "proxy-authenticate", "te", "trailer", "upgrade", "transfer-encoding"]);

/** The headers that stay on this hop: the fixed hop-by-hop names, and every name a Connection header lists. */
function hopHeaders(headers: IncomingHttpHeaders): Set<string> {
	const listed = [headers.connection ?? []]
		.flat()
		.flatMap((value) => String(value).split(","))
		.map((name) => name.trim().toLowerCase())
		.filter(Boolean);
	return new Set([...HOP, ...listed]);
}

/** The canonical text of an address's bytes: what is dialled. */
function addressText(bytes: Uint8Array): string {
	if (bytes.length === 4) return [...bytes].join(".");
	const groups: string[] = [];
	for (let i = 0; i < 16; i += 2) groups.push(((bytes[i]! << 8) | bytes[i + 1]!).toString(16));
	return groups.join(":");
}

const hostOf = (text: string) => JSON.stringify(text.slice(0, 255));
const TARGET_HOST = "x-agentrun-target-host";
const RESOLVE_VERSION = "x-agentrun-resolve";
const RESOLVE_TARGET = "x-agentrun-resolve-target";
const MAX_RESOLVED_ADDRESSES = 64;
const DNS_HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.?$/i;
const headerCount = (req: IncomingMessage, name: string) => req.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === name).length;

export async function startEgressProxy(options: EgressProxyOptions): Promise<EgressProxy> {
	const { socketPath, maxTunnels, maxConnections, log } = options;
	const allow = options.allow === undefined ? undefined : parseAllow(options.allow);
	const names = (allow ?? []).filter((entry) => !entry.includes("/"));
	const cidrs = (allow ?? []).filter((entry) => entry.includes("/")).map((entry) => cidrOf(entry) as Cidr);
	// The hint goes into a status line, which carries printable ASCII only: Node refuses anything else there (an em dash
	// included), and a control character would end the line.
	if (options.allowHint !== undefined && !/^[\x20-\x7e]*$/.test(options.allowHint)) throw new Error("the egress proxy's allowHint holds a character a status line cannot carry: printable ASCII only");
	const hinted = (words: string) => (options.allowHint ? `${words}: ${options.allowHint}` : words);
	/** The refusal of a target off the list, or undefined: checked before any lookup. */
	const offList = (host: string, port: number): Refusal | undefined => {
		if (allow === undefined) return undefined;
		// A phrase holds only a plain host: anything else is named as such.
		const shown = /^[A-Za-z0-9._:-]+$/.test(host) ? host : "the host";
		const literal = addressBytes(host);
		const words =
			literal !== undefined && cidrs.length === 0
				? hinted(`${shown} is an address, not a name on this box's network list`)
				: literal !== undefined
					? !cidrs.some((cidr) => inCidr(literal, cidr))
						? hinted(`${shown} is not on this box's network list`)
						: undefined
					: !listedHost(names, host)
						? hinted(`${shown} is not on this box's network list`)
						: undefined;
		const portWords = words === undefined && !LISTED_PORTS.includes(port) ? `${shown}:${port} is not open on this box's network list, which takes ports 80 and 443 only` : undefined;
		const said = words ?? portWords;
		return said === undefined ? undefined : { status: 403, reason: "not-listed", socks: 2, words: said };
	};
	const lookup: EgressLookup = options.lookup ?? ((hostname, opts, callback) => dnsLookup(hostname, opts, callback));
	const dial = options.dial ?? ((address: string, port: number) => netConnect({ host: address, port }));
	const sockets = new Set<Duplex>();
	let open = 0;
	let used = 0;
	let closed = false;

	const track = (socket: Duplex) => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
		if (closed) socket.destroy();
	};

	/** The host's addresses at this moment: every interface's, and the seam's. */
	const local = (): string[] => [...Object.values(networkInterfaces()).flatMap((list) => (list ?? []).map((entry) => entry.address)), ...(options.alsoLocal?.() ?? [])];

	/** Resolves `host` once and checks every answer; a caller's pinned IP must be among them. */
	const resolve = async (host: string, pinned?: Uint8Array): Promise<{ address: string; addresses: string[] } | { refused: Refusal; address?: string }> => {
		const literal = addressBytes(host);
		let answers: Uint8Array[];
		if (literal) answers = [literal];
		else {
			if (!/^[A-Za-z0-9._-]+$/.test(host) || host.length > 253) return { refused: { status: 400, reason: "invalid host", socks: 4 } };
			try {
				const found = await new Promise<{ address: string }[]>((ok, fail) => lookup(host, { all: true, verbatim: true }, (error, list) => (error ? fail(error) : ok(list))));
				answers = [];
				for (const entry of found) {
					const bytes = addressBytes(entry.address);
					if (!bytes) return { refused: { status: 502, reason: "invalid DNS answer", socks: 4 } };
					answers.push(bytes);
				}
			} catch {
				return { refused: { status: 502, reason: "name not resolved", socks: 4 } };
			}
			if (answers.length === 0) return { refused: { status: 502, reason: "name not resolved", socks: 4 } };
		}
		const here = local();
		for (const bytes of answers) {
			const verdict = checkAddress(bytes, here);
			if (!verdict.ok) return { refused: { status: 403, reason: verdict.class, socks: 2 }, address: addressText(bytes) };
		}
		if (pinned && !answers.some((bytes) => bytes.length === pinned.length && bytes.every((byte, at) => byte === pinned[at]))) {
			return { refused: { status: 403, reason: "pinned address mismatch", socks: 2 }, address: addressText(pinned) };
		}
		return { address: addressText(pinned ?? answers[0]!), addresses: answers.map(addressText) };
	};

	/** A connection may open now: the cap and the budget. Takes a slot; `release` gives it back. */
	const admit = (): Refusal | undefined => {
		if (open >= maxTunnels) return { status: 429, reason: "tunnel cap", socks: 2 };
		if (used >= maxConnections) return { status: 429, reason: "connection budget", socks: 2 };
		open++;
		used++;
		return undefined;
	};

	/** Resolve, check, admit and dial: the upstream socket once it connects, or the refusal. */
	const reach = async (kind: string, host: string, port: number, pinned?: Uint8Array): Promise<{ socket: Socket; address: string } | { refused: Refusal }> => {
		const unlisted = offList(host, port);
		if (unlisted) {
			log(`egress ${kind} host=${hostOf(host)} port=${port} ip=- class=${unlisted.reason}`);
			return { refused: unlisted };
		}
		const target = await resolve(host, pinned);
		if ("refused" in target) {
			log(`egress ${kind} host=${hostOf(host)} port=${port} ip=${target.address ?? "-"} class=${target.refused.reason}`);
			return target;
		}
		const full = admit();
		if (full) {
			log(`egress ${kind} host=${hostOf(host)} port=${port} ip=${target.address} class=${full.reason}`);
			return { refused: full };
		}
		log(`egress ${kind} host=${hostOf(host)} port=${port} ip=${target.address} class=ok`);
		const upstream = dial(target.address, port);
		track(upstream);
		upstream.once("close", () => open--);
		return await new Promise((ok) => {
			upstream.once("connect", () => ok({ socket: upstream, address: target.address }));
			upstream.once("error", () => ok({ refused: { status: 502, reason: "dial failed", socks: 5 } }));
		});
	};

	// HTTP: CONNECT, and plain requests in absolute form.
	const http = createHttpServer();
	const refuseRaw = (socket: Duplex, refusal: Refusal) => {
		const body = `${refusal.words ?? `egress refused: ${refusal.reason}`}\n`;
		socket.end(
			`HTTP/1.1 ${refusal.status} ${refusal.words ?? `Egress refused: ${refusal.reason}`}\r\nx-egress-refused: ${refusal.reason}\r\ncontent-type: text/plain\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
		);
	};
	const refuse = (res: ServerResponse, refusal: Refusal) => {
		const body = `${refusal.words ?? `egress refused: ${refusal.reason}`}\n`;
		res.writeHead(refusal.status, refusal.words ?? `Egress refused: ${refusal.reason}`, {
			"x-egress-refused": refusal.reason,
			"content-type": "text/plain",
			"content-length": Buffer.byteLength(body),
			connection: "close",
		});
		res.end(body);
	};

	http.on("connect", (req: IncomingMessage, client: Duplex, head: Buffer) => {
		void (async () => {
			if (req.headers[RESOLVE_VERSION] !== undefined || req.headers[RESOLVE_TARGET] !== undefined) return refuseRaw(client, { status: 400, reason: "resolution requires OPTIONS", socks: 1 });
			const target = /^\[([0-9A-Fa-f:.%a-zA-Z]+)\]:(\d{1,5})$/.exec(req.url ?? "") ?? /^([^:[\]/@\s]+):(\d{1,5})$/.exec(req.url ?? "");
			const port = Number(target?.[2]);
			if (!target || !(port >= 1 && port <= 65535)) return refuseRaw(client, { status: 400, reason: "invalid target", socks: 1 });
			let host = target[1]!;
			let pinned: Uint8Array | undefined;
			if (req.headers[TARGET_HOST] !== undefined) {
				const logical = req.headers[TARGET_HOST];
				const count = headerCount(req, TARGET_HOST);
				if (count !== 1 || typeof logical !== "string" || logical.length > 253 || !DNS_HOST.test(logical) || addressBytes(logical) !== undefined || !isIP(host)) {
					return refuseRaw(client, { status: 400, reason: "invalid pinned target", socks: 1 });
				}
				pinned = addressBytes(host)!;
				host = logical.toLowerCase().replace(/\.$/, "");
			}
			const reached = await reach("connect", host, port, pinned);
			if ("refused" in reached) return refuseRaw(client, reached.refused);
			// A client that left during the lookup or the dial gets no tunnel: its socket goes, and so does its slot.
			if (client.destroyed) return void reached.socket.destroy();
			client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			if (head.length) reached.socket.write(head);
			reached.socket.pipe(client).pipe(reached.socket);
			reached.socket.on("error", () => client.destroy());
			client.on("error", () => reached.socket.destroy());
			reached.socket.on("close", () => client.destroy());
			client.on("close", () => reached.socket.destroy());
		})();
	});

	http.on("upgrade", (_req: IncomingMessage, client: Duplex) => refuseRaw(client, { status: 400, reason: "upgrade not supported", socks: 7 }));

	http.on("request", (req: IncomingMessage, res: ServerResponse) => {
		// Watched from the start: a client that leaves during the lookup or the dial is gone before any listener below exists.
		let gone = false;
		res.once("close", () => (gone = true));
		void (async () => {
			if (req.headers[RESOLVE_VERSION] !== undefined || req.headers[RESOLVE_TARGET] !== undefined) {
				const requested = req.headers[RESOLVE_TARGET];
				const target = typeof requested === "string" ? /^([^:]+):(\d{1,5})$/.exec(requested) : null;
				const name = target?.[1] ?? "", port = Number(target?.[2]);
				const validName = name.length <= 253 && DNS_HOST.test(name) && addressBytes(name) === undefined;
				const validPort = port >= 1 && port <= 65535;
				const host = validName ? name.toLowerCase().replace(/\.$/, "") : "-";
				const decision = (reason: string, address = "-") => log(`egress resolve host=${hostOf(host)} port=${validPort ? port : 0} ip=${address} class=${reason}`);
				const refused = (refusal: Refusal, address = "-") => {
					decision(refusal.reason, address);
					return refuse(res, refusal);
				};
				if (req.headers[TARGET_HOST] !== undefined) return refused({ status: 400, reason: "pinned target requires CONNECT", socks: 1 });
				if (req.method !== "OPTIONS" || req.url !== "*" || req.headers[RESOLVE_VERSION] !== "1" || headerCount(req, RESOLVE_VERSION) !== 1 || headerCount(req, RESOLVE_TARGET) !== 1 ||
					req.headers["transfer-encoding"] !== undefined || (req.headers["content-length"] !== undefined && req.headers["content-length"] !== "0") ||
					!validName || !validPort) {
					return refused({ status: 400, reason: "invalid resolution request", socks: 1 });
				}
				const unlisted = offList(host, port);
				if (unlisted) return refused(unlisted);
				// A resolution consumes the same bounded request budget and an in-flight slot, without opening a target socket.
				const full = admit();
				if (full) return refused(full);
				try {
					const answer = await new Promise<Awaited<ReturnType<typeof resolve>>>((done) => {
						const finish = (value: Awaited<ReturnType<typeof resolve>>) => {
							clearTimeout(timer);
							res.off("close", stopped);
							done(value);
						};
						const stopped = () => finish({ refused: { status: 504, reason: "resolution stopped", socks: 4 } });
						const timer = setTimeout(stopped, 10_000);
						timer.unref();
						res.once("close", stopped);
						if (gone) stopped();
						else void resolve(host).then(finish, stopped);
					});
					if (gone) {
						decision("resolution cancelled");
						return;
					}
					if ("refused" in answer) return refused(answer.refused, answer.address);
					if (answer.addresses.length > MAX_RESOLVED_ADDRESSES) return refused({ status: 502, reason: "too many DNS answers", socks: 4 });
					const body = JSON.stringify({ version: 1, addresses: answer.addresses });
					decision("ok", answer.addresses.join(","));
					res.writeHead(200, { [RESOLVE_VERSION]: "1", "content-type": "application/json", "content-length": Buffer.byteLength(body), connection: "close" });
					res.end(body);
				} finally { open--; }
				return;
			}
			if (req.headers[TARGET_HOST] !== undefined) return refuse(res, { status: 400, reason: "pinned target requires CONNECT", socks: 1 });
			let url: URL;
			try {
				url = new URL(req.url ?? "");
			} catch {
				return refuse(res, { status: 400, reason: "not an absolute URI", socks: 1 });
			}
			if (url.protocol !== "http:") return refuse(res, { status: 400, reason: "not an http URI", socks: 1 });
			const host = url.hostname.replace(/^\[|\]$/g, "");
			const port = url.port === "" ? 80 : Number(url.port);
			if (req.headers.host !== undefined) {
				let named: URL | undefined;
				try {
					named = new URL(`http://${req.headers.host}`);
				} catch {}
				if (!named || named.hostname !== url.hostname || (named.port === "" ? 80 : Number(named.port)) !== port) {
					log(`egress http host=${hostOf(host)} port=${port} ip=- class=host mismatch`);
					return refuse(res, { status: 400, reason: "host mismatch", socks: 1 });
				}
			}
			const reached = await reach("http", host, port);
			if ("refused" in reached) return refuse(res, reached.refused);
			if (gone) return void reached.socket.destroy();
			const headers: IncomingHttpHeaders = {};
			const hop = hopHeaders(req.headers);
			for (const [name, value] of Object.entries(req.headers)) if (!hop.has(name)) headers[name] = value;
			headers.host = url.host;
			headers.connection = "close";
			// The request goes over the socket already dialled to the checked address. Its host and port name that address too,
			// so nothing else is reached even if the socket were not used (with `agent: false`, Node ignores createConnection
			// and dials host and port itself).
			const upstream = httpRequest({ host: reached.address, port, method: req.method, path: `${url.pathname}${url.search}`, headers, createConnection: () => reached.socket });
			upstream.on("response", (answer) => {
				const out: Record<string, string | string[]> = {};
				const back = hopHeaders(answer.headers);
				for (const [name, value] of Object.entries(answer.headers)) if (!back.has(name) && value !== undefined) out[name] = value;
				res.writeHead(answer.statusCode ?? 502, answer.statusMessage, out);
				answer.pipe(res);
			});
			upstream.on("error", () => (res.headersSent ? res.destroy() : refuse(res, { status: 502, reason: "upstream failed", socks: 1 })));
			req.pipe(upstream);
			res.on("close", () => reached.socket.destroy());
		})();
	});

	// SOCKS5: a greeting offering "no authentication", then one CONNECT.
	const socks = (client: Socket) => {
		let buffer = Buffer.alloc(0);
		let stage: "greet" | "request" | "done" = "greet";
		const reply = (code: number) => Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);
		const onData = (chunk: Buffer) => {
			buffer = Buffer.concat([buffer, chunk]);
			if (buffer.length > 1024) return client.destroy();
			if (stage === "greet") {
				if (buffer.length < 2 || buffer.length < 2 + buffer[1]!) return;
				const methods = buffer.subarray(2, 2 + buffer[1]!);
				buffer = buffer.subarray(2 + buffer[1]!);
				if (!methods.includes(0)) return client.end(Buffer.from([5, 0xff]));
				client.write(Buffer.from([5, 0]));
				stage = "request";
			}
			if (stage !== "request" || buffer.length < 5) return;
			const [version, command, , type] = buffer;
			if (version !== 5) return client.destroy();
			const length = type === 1 ? 4 : type === 4 ? 16 : type === 3 ? 1 + buffer[4]! : -1;
			if (length < 0) return client.end(reply(8));
			if (buffer.length < 4 + length + 2) return;
			stage = "done";
			client.off("data", onData);
			client.setTimeout(0);
			const raw = buffer.subarray(4, 4 + length);
			const host = type === 3 ? raw.subarray(1).toString("latin1") : addressText(raw);
			const port = buffer.readUInt16BE(4 + length);
			const rest = buffer.subarray(4 + length + 2);
			if (command !== 1) {
				const name = command === 2 ? "socks bind" : command === 3 ? "socks udp associate" : "socks command";
				log(`egress socks host=${hostOf(host)} port=${port} ip=- class=${name}`);
				return client.end(reply(7));
			}
			void (async () => {
				const reached = await reach("socks", host, port);
				if ("refused" in reached) return client.end(reply(reached.refused.socks));
				if (client.destroyed) return void reached.socket.destroy();
				client.write(reply(0));
				if (rest.length) reached.socket.write(rest);
				reached.socket.pipe(client).pipe(reached.socket);
				reached.socket.on("error", () => client.destroy());
				client.on("error", () => reached.socket.destroy());
				reached.socket.on("close", () => client.destroy());
				client.on("close", () => reached.socket.destroy());
			})();
		};
		client.on("data", onData);
	};

	const server: Server = createServer((client) => {
		track(client);
		client.on("error", () => client.destroy());
		client.setTimeout(30_000, () => client.destroy());
		client.once("data", (first: Buffer) => {
			client.pause();
			client.unshift(first);
			if (first[0] === 5) {
				socks(client);
				client.resume();
			} else {
				client.setTimeout(0);
				http.emit("connection", client);
				client.resume();
			}
		});
	});

	// A socket already at the path belongs to another proxy while it answers, and is never taken from it. The socket's
	// directory is local; a connect refused there means nothing listens. So only a socket that refuses a connection is
	// removed; any other failure of the probe (EACCES, say) is thrown and the socket left, and anything that is not a socket
	// is left where it is. Two starts that both find the same dead socket could each remove it in turn, the second after
	// the first has linked its live socket there; that needs two proxies for one computer's volume, which its provider
	// never starts, so nothing here guards it (moving the socket aside to check it would leave a live one briefly missing
	// from its path instead).
	const taken = (code: string, what: string) => Object.assign(new Error(`egress proxy: ${socketPath} ${what}`), { code });
	let found: Stats | undefined;
	try {
		found = await lstat(socketPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	if (found) {
		if (!found.isSocket()) throw taken("egress_socket_path_taken", "exists and is not a socket");
		const answer = await new Promise<true | NodeJS.ErrnoException>((ok) => {
			const probe = netConnect(socketPath);
			probe.once("connect", () => {
				probe.destroy();
				ok(true);
			});
			probe.once("error", (error: NodeJS.ErrnoException) => ok(error));
		});
		if (answer === true) throw taken("egress_socket_in_use", "is a live egress proxy's socket");
		if (answer.code !== "ECONNREFUSED") throw answer;
		await unlink(socketPath);
	}
	// Made under a name of its own and made 0600 before it gets its path, so it is never reachable there with a wider
	// mode. The path is a hard link, never a rename. Between the check above and this link, another start can put a socket
	// at the path: a link then fails (EEXIST, refused as egress_socket_in_use), where a rename would replace that socket
	// silently. No test can hold that window open, so this comment is its record. The temporary name is removed once linked.
	const making = join(dirname(socketPath), `.egress-${randomBytes(6).toString("hex")}.sock`);
	await new Promise<void>((ok, fail) => {
		server.once("error", fail);
		server.listen(making, () => {
			server.off("error", fail);
			ok();
		});
	});
	try {
		await chmod(making, 0o600);
		await link(making, socketPath);
	} catch (error) {
		server.close();
		await unlink(making).catch(() => {});
		if ((error as NodeJS.ErrnoException).code === "EEXIST") throw taken("egress_socket_in_use", "was taken while this proxy started");
		throw error;
	}
	// This socket's inode: close removes the path only while it still holds it, never a socket another start put there.
	const mine = await lstat(making);
	await unlink(making).catch(() => {});

	return {
		socketPath,
		async close() {
			if (closed) return;
			closed = true;
			const done = new Promise<void>((ok) => server.close(() => ok()));
			for (const socket of sockets) socket.destroy();
			http.close();
			await done;
			const now = await lstat(socketPath).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "ENOENT") throw error;
			});
			if (now && now.dev === mine.dev && now.ino === mine.ino) await unlink(socketPath);
		},
	};
}
