// The made-up app the live checks run inside a sandbox: `node made-up-app.js --port <n> [--local-port <n>] [--ballast-mb <n>]
// [--host <address>]`. A test on a developer's machine gives --host, so that its app is not open to the network.
// It answers plain requests, a streamed one and a WebSocket, and keeps in memory what only a process that never ended
// can still say: a random secret, a counter, and every gap in its own clock ticks, so a caller can tell from the app
// itself when it was asleep and how many requests reached it. No packages, only Node's own modules.
import { createHash, randomBytes, randomFillSync } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { parseArgs } from "node:util";
import { acceptOf, FrameReader, textFrame } from "./ws.js";

const { values } = parseArgs({ options: { port: { type: "string" }, "local-port": { type: "string" }, host: { type: "string", default: "0.0.0.0" }, "ballast-mb": { type: "string", default: "0" } } });
const TICK_MS = 250;
/** A gap between ticks this long is a sleep, not a busy moment. */
const GAP_MS = 1_500;

const secret = randomBytes(16).toString("hex");
const ballast = randomFillSync(Buffer.alloc(Number(values["ballast-mb"]) * 1024 * 1024));
const ballastSum = () => createHash("sha256").update(ballast).digest("hex");
const startedAt = Date.now();
let requests = 0;
let late = 0;
let ticks = 0;
const gaps: { from: number; to: number }[] = [];
let last = Date.now();
setInterval(() => {
	const now = Date.now();
	if (now - last > GAP_MS) gaps.push({ from: last, to: now });
	last = now;
	ticks++;
}, TICK_MS);

const json = (res: ServerResponse, value: unknown) => {
	res.setHeader("content-type", "application/json");
	res.end(JSON.stringify(value));
};

function answer(req: IncomingMessage, res: ServerResponse): void {
	const url = new URL(req.url ?? "/", "http://app");
	if (url.pathname.startsWith("/late")) {
		late++;
		return json(res, { late });
	}
	requests++;
	if (url.pathname === "/health") return json(res, { app: "agentrun-live", pid: process.pid, secret, startedAt, requests, late, ticks, gaps });
	if (url.pathname === "/ballast") return json(res, { mb: ballast.length / 1024 / 1024, sha256: ballastSum() });
	if (url.pathname === "/echo") {
		const hash = createHash("sha256");
		let bytes = 0;
		req.on("data", (chunk: Buffer) => {
			hash.update(chunk);
			bytes += chunk.length;
		});
		req.on("end", () => json(res, { method: req.method, bytes, sha256: hash.digest("hex"), header: req.headers["x-live"] ?? null }));
		return;
	}
	if (url.pathname === "/stream") {
		// n lines, one each `ms`: a proxy that holds an answer back until it is whole gives them all at once.
		const n = Number(url.searchParams.get("n") ?? 5);
		const ms = Number(url.searchParams.get("ms") ?? 200);
		res.setHeader("content-type", "text/event-stream");
		let sent = 0;
		const timer = setInterval(() => {
			res.write(`data: ${++sent}\n\n`);
			if (sent < n) return;
			clearInterval(timer);
			res.end();
		}, ms);
		res.on("close", () => clearInterval(timer));
		return;
	}
	res.statusCode = 404;
	json(res, { error: "no such path" });
}

function serve(port: string, host: string): void {
	const server = createServer(answer);
	server.keepAliveTimeout = 0;
	server.on("upgrade", (req, socket) => {
		requests++;
		socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptOf(String(req.headers["sec-websocket-key"]))}\r\n\r\n`);
		const frames = new FrameReader();
		socket.on("data", (chunk: Buffer) => {
			for (const text of frames.push(chunk)) socket.write(textFrame(`echo ${text}`, false));
		});
		socket.on("error", () => socket.destroy());
	});
	server.listen(Number(port), host);
}
if (values.port !== undefined) serve(values.port, values.host);
if (values["local-port"] !== undefined) serve(values["local-port"], "127.0.0.1");
