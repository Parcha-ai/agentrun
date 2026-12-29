// How the live checks reach a sandbox's port from outside: HTTP/1.1 to the host name Archil gave, its token in the
// X-Archil-Token header (Archil's port tokens work no other way). Plain requests, a streamed answer read as it comes,
// a WebSocket, and connections kept open so that a late request can travel on an old one.
import { randomBytes } from "node:crypto";
import { Agent as HttpAgent, type ClientRequest, request as httpRequest, type IncomingMessage } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import type { Socket } from "node:net";
import { acceptOf, FrameReader, textFrame } from "./guest/ws.js";
import type { Door } from "./lab.js";
import { CallFailed, cut } from "./vendor.js";

/** The code of a request this side gave up on, which ends its connection. */
export const NO_ANSWER = "NO_ANSWER";

export interface Answer {
	status: number;
	body: Buffer;
	ms: number;
}

export interface Ask {
	method?: string;
	body?: Uint8Array;
	headers?: Record<string, string>;
	timeoutMs?: number;
	agent?: HttpAgent;
	/** The connection the request goes on, new or kept, when it has one. */
	onSocket?(socket: Socket): void;
}

/** Connections that stay open between requests, at most `size`. destroy() ends them. */
export const keptOpen = (door: Door, size: number): HttpAgent => new (door.base.protocol === "https:" ? HttpsAgent : HttpAgent)({ keepAlive: true, maxSockets: size, maxFreeSockets: size });

function begin(door: Pick<Door, "base"> & { token?: string }, path: string, { method = "GET", body, headers = {}, timeoutMs = 30_000, agent, onSocket }: Ask): ClientRequest {
	const send = door.base.protocol === "https:" ? httpsRequest : httpRequest;
	const req = send(new URL(path, door.base), {
		method,
		// Without an agent each request has a connection of its own.
		agent: agent ?? false,
		headers: { ...(door.token === undefined ? {} : { "X-Archil-Token": door.token }), ...(body === undefined ? {} : { "content-length": String(body.length) }), ...headers },
	});
	req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error(`no answer in ${timeoutMs} ms`), { code: NO_ANSWER })));
	if (onSocket !== undefined) req.on("socket", onSocket);
	return req;
}

export function ask(door: Pick<Door, "base"> & { token?: string }, path: string, options: Ask = {}): Promise<Answer> {
	const from = performance.now();
	return new Promise((resolve, no) => {
		const reject = (error: unknown) => no(new CallFailed(`${options.method ?? "GET"} ${path}`, error));
		const req = begin(door, path, options);
		req.on("error", reject);
		req.on("response", (res) => {
			const chunks: Buffer[] = [];
			res.on("data", (chunk: Buffer) => chunks.push(chunk));
			res.on("error", reject);
			res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks), ms: performance.now() - from }));
		});
		req.end(options.body);
	});
}

export async function askJson<T>(door: Door, path: string, options: Ask = {}): Promise<T> {
	const { status, body } = await ask(door, path, options);
	if (status !== 200) throw new Error(`${path} answered ${status}: ${cut(body.toString("utf8"), 200)}`);
	return JSON.parse(body.toString("utf8")) as T;
}

export interface Streamed {
	/** When each piece came, ms after the first. */
	at: number[];
	text: string;
	/** The answer, still open or not, for a caller that wants to hold it. */
	res: IncomingMessage;
}

/** Reads a streamed answer to its end, noting when each piece came. */
export function readStream(door: Door, path: string, timeoutMs = 30_000): Promise<Streamed> {
	return new Promise((resolve, no) => {
		const reject = (error: unknown) => no(new CallFailed(`the stream ${path}`, error));
		const req = begin(door, path, { timeoutMs });
		req.on("error", reject);
		req.on("response", (res) => {
			if (res.statusCode !== 200) return void reject(new Error(`it answered ${res.statusCode}`));
			const at: number[] = [];
			let text = "";
			let first: number | undefined;
			res.on("data", (chunk: Buffer) => {
				first ??= performance.now();
				at.push(Math.round(performance.now() - first));
				text += chunk.toString("utf8");
			});
			res.on("error", reject);
			res.on("end", () => resolve({ at, text, res }));
		});
		req.end();
	});
}

/** Opens a streamed answer and leaves it open: settles at its first piece, which must come in time. The caller destroys
 *  it. */
export function holdStream(door: Door, path: string, timeoutMs: number): Promise<IncomingMessage> {
	return new Promise((resolve, no) => {
		const reject = (error: unknown) => no(new CallFailed(`the held stream ${path}`, error));
		const req = begin(door, path, { timeoutMs: 0 });
		const late = setTimeout(() => req.destroy(new Error(`a streamed answer gave no first piece in ${timeoutMs} ms`)), timeoutMs);
		req.on("close", () => clearTimeout(late));
		req.on("error", reject);
		req.on("response", (res) => {
			res.on("error", () => {});
			if (res.statusCode !== 200) return void reject(new Error(`it answered ${res.statusCode}`));
			res.once("data", () => {
				clearTimeout(late);
				resolve(res);
			});
		});
		req.end();
	});
}

export interface Talk {
	/** Sends a text and gives the next text back. */
	say(text: string, timeoutMs?: number): Promise<string>;
	/** Sends and waits for nothing: false when the connection is closed already. */
	send(text: string): boolean;
	readonly socket: Socket;
	close(): void;
}

export function webSocket(door: Door, path: string, timeoutMs = 30_000): Promise<Talk> {
	const key = randomBytes(16).toString("base64");
	return new Promise((resolve, no) => {
		const reject = (error: unknown) => no(new CallFailed("the WebSocket's opening", error));
		const req = begin(door, path, { timeoutMs, headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": key } });
		req.on("error", reject);
		req.on("response", (res) => {
			res.resume();
			reject(new Error(`it answered ${res.statusCode}, not 101`));
		});
		req.on("upgrade", (res, socket: Socket, head) => {
			if (res.headers["sec-websocket-accept"] !== acceptOf(key)) return void reject(new Error("its answer has the wrong accept key"));
			socket.setTimeout(0);
			const frames = new FrameReader();
			const texts: string[] = [];
			const waiting: ((text: string) => void)[] = [];
			const take = (chunk: Buffer) => {
				for (const text of frames.push(chunk)) {
					const next = waiting.shift();
					if (next === undefined) texts.push(text);
					else next(text);
				}
			};
			take(head);
			socket.on("data", take);
			socket.on("error", () => socket.destroy());
			resolve({
				say: (text, ms = timeoutMs) => new Promise<string>((heard, no) => {
					const timer = setTimeout(() => no(new Error(`the WebSocket gave nothing back in ${ms} ms`)), ms);
					waiting.push((back) => {
						clearTimeout(timer);
						heard(back);
					});
					socket.write(textFrame(text, true));
				}),
				send: (text) => socket.writable && (socket.write(textFrame(text, true)), true),
				socket,
				close: () => void socket.destroy(),
			});
		});
		req.end();
	});
}

/** How one connection ended: when, and who ended it. `there` is Archil's edge, or the app behind it. */
export interface Ended {
	at: number;
	by: "there" | "here";
}

/** Connections that are watched from their opening to their end. One that ends was ended from there, unless this side
 *  says that it gave it up: an idle connection's end comes with no event that tells the two apart. */
export class Connections {
	readonly #all = new Map<Socket, number | undefined>();
	readonly #givenUp = new Set<Socket>();
	add(socket: Socket): void {
		if (this.#all.has(socket)) return;
		this.#all.set(socket, undefined);
		socket.once("close", () => void this.#all.set(socket, performance.now()));
	}
	giveUp(socket: Socket): void {
		this.#givenUp.add(socket);
	}
	has(socket: Socket): boolean {
		return this.#all.has(socket);
	}
	get size(): number {
		return this.#all.size;
	}
	/** How each ended; one that is open still has no end. */
	ends(): (Ended | undefined)[] {
		return [...this.#all].map(([socket, at]) => (at === undefined ? undefined : { at, by: this.#givenUp.has(socket) ? "here" : "there" }));
	}
}
