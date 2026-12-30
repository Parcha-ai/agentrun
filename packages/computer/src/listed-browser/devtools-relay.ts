// The way in to a sandboxed browser's DevTools, whose own socket has no lock and stays on the sandbox's loopback: an HTTP
// server on a port the sandbox's vendor publishes, which takes one thing, a WebSocket upgrade at RELAY_PATH that shows the
// secret in RELAY_HEADER, and then passes bytes both ways unread. The vendor's own token is a first lock in front of it;
// this one holds where a program inside the sandbox reaches the port, as the browser's own user can.
//
// Chrome is told nothing of the client: the upgrade it gets is written here, with the client's WebSocket key and no other
// header, so neither the secret nor the vendor's token ever reaches the browser. It offers no compression, so a message
// is never longer than the bytes that carry it.
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { type AddressInfo, connect } from "node:net";
import type { Duplex } from "node:stream";

/** The header a client shows the secret in. */
export const RELAY_HEADER = "x-agentrun-browser-secret";
/** The one path it takes: the browser's DevTools socket. */
export const RELAY_PATH = "/devtools/browser";
/** The port of the sandbox it listens on, which the sandbox's vendor publishes. */
export const RELAY_PORT = 8722;
/** Clients at once: a driver, a live view and the calls beside them each hold one. */
const MAX_CLIENTS = 32;
/** Connections at once, those that have not shown the secret among them, and how long one has to ask. */
const MAX_CONNECTIONS = 128;
const ASK_MS = 10_000;
const LOOPBACK = "127.0.0.1"; // key-gate: loopback-rule the sandbox's Chrome listens on its loopback alone

export interface DevToolsRelayOptions {
	host: string;
	port: number;
	secret: string;
	/** Chrome's debugging port, and its browser path once it is known: undefined before, when a client is told 503. */
	devtools: { port: number; path: () => string | undefined };
}

export interface DevToolsRelay {
	readonly port: number;
	close(): Promise<void>;
}

const digest = (text: string) => createHash("sha256").update(text).digest();

export async function startDevToolsRelay({ host, port, secret, devtools }: DevToolsRelayOptions): Promise<DevToolsRelay> {
	const expected = digest(secret);
	const sockets = new Set<Duplex>();
	let clients = 0;
	/** The answer to a request that gets no socket, or undefined for one that does. The secret is read first, so nothing else is learned without it. */
	const refusal = (req: IncomingMessage): number | undefined => {
		const shown = req.headers[RELAY_HEADER];
		if (typeof shown !== "string" || !timingSafeEqual(digest(shown), expected)) return 401;
		if (req.method !== "GET" || req.url !== RELAY_PATH) return 404;
		if (req.headers.upgrade?.toLowerCase() !== "websocket" || !/^[A-Za-z0-9+/]{22}==$/.test(req.headers["sec-websocket-key"] ?? "")) return 400;
		if (devtools.path() === undefined || clients >= MAX_CLIENTS) return 503;
		return undefined;
	};
	const server = createServer({ headersTimeout: ASK_MS, requestTimeout: ASK_MS, keepAlive: false }, (req, res) => {
		res.writeHead(refusal(req) ?? 400, { connection: "close", "content-length": 0 });
		res.end();
	});
	server.maxConnections = MAX_CONNECTIONS;
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
	});
	server.on("upgrade", (req: IncomingMessage, client: Duplex, head: Buffer) => {
		client.on("error", () => client.destroy());
		const refused = refusal(req);
		if (refused !== undefined) return void client.end(`HTTP/1.1 ${refused} Refused\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
		clients++;
		const chrome = connect(devtools.port, LOOPBACK);
		sockets.add(chrome);
		chrome.once("close", () => {
			clients--;
			sockets.delete(chrome);
			client.destroy();
		});
		chrome.on("error", () => chrome.destroy());
		client.once("close", () => chrome.destroy());
		chrome.write(`GET ${devtools.path()} HTTP/1.1\r\nHost: ${LOOPBACK}:${devtools.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${req.headers["sec-websocket-key"]}\r\n\r\n`);
		if (head.length > 0) chrome.write(head);
		client.pipe(chrome).pipe(client);
	});
	await new Promise<void>((done, failed) => server.once("error", failed).listen(port, host, () => done()));
	return {
		port: (server.address() as AddressInfo).port,
		close: () =>
			new Promise<void>((done) => {
				server.close(() => done());
				for (const socket of sockets) socket.destroy();
			}),
	};
}
