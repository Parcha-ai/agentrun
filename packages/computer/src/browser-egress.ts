// A fenced browser's one way out (chrome.ts chromeFence names it to Chrome): the egress proxy (docker/egress-proxy.ts) on
// a Unix socket of its own, and a relay on an ephemeral loopback port in front of it, since Chrome takes a proxy over TCP
// alone. The relay passes each connection to the socket unread; the proxy decides. Both live in the process that starts
// them, so a browser whose supervisor is gone reaches nothing. The local browser's supervisor (local-supervisor.ts) and
// the gate of a browser in a sandbox of its own (listed-browser/gate.ts) each hold one.
import { createWriteStream } from "node:fs";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { type EgressProxyOptions, startEgressProxy } from "./docker/egress-proxy.js";

/** How much of the proxy's decisions are kept: a long session's log stops there. */
const EGRESS_LOG_BYTES = 1024 * 1024;
/** Connections open at once, and in all: Chrome holds up to 32 sockets to one proxy, and a page opens one to each host it loads from (#1718's numbers). */
const MAX_TUNNELS = 128;
const MAX_CONNECTIONS = 100_000;
/** Where the relay to the proxy listens: this machine's loopback, which the proxy itself refuses. */
const RELAY_HOST = "127.0.0.1"; // key-gate: loopback-rule a browser's relay to its egress proxy listens here

export interface BrowserEgressOptions extends Pick<EgressProxyOptions, "socketPath" | "allow" | "ports" | "lookup" | "dial"> {
	/** The file the proxy's decisions go to, 0600: its first 1 MiB. */
	logPath: string;
}

export interface BrowserEgress {
	/** The relay's port on loopback, and the proxy as Chrome is given it. */
	readonly port: number;
	readonly url: string;
	/** Ends every connection, the relay and the proxy, whose socket goes. */
	close(): Promise<void>;
}

/** Starts the proxy and the relay in front of it. Throws in words, leaving neither, when one can't listen. */
export async function startBrowserEgress({ logPath, ...proxied }: BrowserEgressOptions): Promise<BrowserEgress> {
	const log = createWriteStream(logPath, { flags: "a", mode: 0o600 });
	// A log that can't be written (a full disk) is no reason to end a browser.
	log.on("error", () => undefined);
	let logged = 0;
	const proxy = await startEgressProxy({
		...proxied,
		maxTunnels: MAX_TUNNELS,
		maxConnections: MAX_CONNECTIONS,
		log: (line) => {
			if (logged > EGRESS_LOG_BYTES) return;
			logged += line.length + 1;
			log.write(`${line}\n`);
		},
	});
	const open = new Set<Socket>();
	const relay = createServer((client) => {
		const upstream = connect(proxied.socketPath);
		for (const socket of [client, upstream]) {
			open.add(socket);
			socket.once("close", () => open.delete(socket));
			socket.on("error", () => {
				client.destroy();
				upstream.destroy();
			});
		}
		client.pipe(upstream).pipe(client);
	});
	const close = async () => {
		await new Promise<void>((done) => {
			relay.close(() => done());
			for (const socket of open) socket.destroy();
		});
		await proxy.close().catch(() => undefined);
		log.end();
	};
	try {
		await new Promise<void>((done, failed) => relay.once("error", failed).listen(0, RELAY_HOST, () => done()));
	} catch (error) {
		await close();
		throw new Error(`the relay to the browser's egress proxy could not listen on loopback (${(error as Error).message})`);
	}
	const { port } = relay.address() as AddressInfo;
	return { port, url: `http://${RELAY_HOST}:${port}`, close };
}
