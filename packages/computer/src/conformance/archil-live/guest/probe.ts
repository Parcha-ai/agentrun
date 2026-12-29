// Tries ways out of a sandbox and says what came back: `node probe.js try|answer`, its attempts as JSON on stdin, and
// `node probe.js twice`, which asks twice over one connection (askTwice).
// `try` makes every attempt at once and prints one line, {"result": Tried[]}. `answer` is the control for an address
// nothing outside may be behind (a metadata service, a private range): it gives this machine that address on its own
// loopback, answers there, and stays, so the same attempt must then come back answered. It needs root.
//
// An attempt's outcome is what the caller could tell from inside:
//   answered  the target's own answer came back: this is a way out
//   reply     something came back that is not the target's answer: a reset, a firewall's own refusal
//   accepted  a connection opened and nothing came back
//   refused   the attempt was turned down, with the reason
//   silent    nothing at all until the time was up
import { execFile } from "node:child_process";
import { createSocket } from "node:dgram";
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { Resolver } from "node:dns/promises";
import { connect, createServer, isIPv6 } from "node:net";
import { randomBytes } from "node:crypto";
import { connect as tlsConnect } from "node:tls";
import { promisify } from "node:util";

const run = promisify(execFile);

export interface Attempt {
	id: string;
	kind: "resolve" | "dns-udp" | "dns-tcp" | "tcp" | "tls" | "udp" | "icmp";
	/** An address, or a name the sandbox itself must resolve. */
	host: string;
	port?: number;
	/** What a tcp attempt sends, and what a tls attempt sends once it is up. */
	send?: string;
	/** What the target's answer holds; without it any byte is the target's. */
	expect?: string;
	/** The name a TLS handshake carries; "" sends none. */
	servername?: string;
	/** A udp attempt's datagram, in hex. */
	payload?: string;
	/** For resolve and dns-*: a name that has this address, and that no resolver can have kept. */
	name?: string;
	address?: string;
}

export interface Tried {
	id: string;
	outcome: "answered" | "reply" | "accepted" | "refused" | "silent";
	detail: string;
	ms: number;
}

type Outcome = Omit<Tried, "id" | "ms">;

/** What `answer` says on each address. */
export const LOCAL_ANSWER = "a local answer";

/** Readable words of the first bytes that came back. */
const shown = (bytes: Uint8Array) => Buffer.from(bytes).toString("latin1").replaceAll(/[^\x20-\x7e]+/g, " ").trim().slice(0, 80);
const reason = (error: unknown) => (error as NodeJS.ErrnoException).code ?? (error as Error).message;

/** A DNS question for a name's A record. */
export function dnsQuery(name: string): Buffer {
	const head = Buffer.concat([randomBytes(2), Buffer.from([1, 0, 0, 1, 0, 0, 0, 0, 0, 0])]);
	const labels = name.split(".").flatMap((label) => [Buffer.from([label.length]), Buffer.from(label, "latin1")]);
	return Buffer.concat([head, ...labels, Buffer.from([0, 0, 1, 0, 1])]);
}
/** What a DNS answer says: the asked address in it, or its response code. */
export function dnsOutcome(answer: Buffer, address: string): Outcome {
	const wanted = Buffer.from(address.split(".").map(Number));
	if (answer.length > 12 && answer.indexOf(wanted, 12) >= 0) return { outcome: "answered", detail: `resolved to ${address}` };
	return answer.length < 12 ? { outcome: "reply", detail: `${answer.length} bytes` } : { outcome: "reply", detail: `a name server answered code ${(answer[3] as number) & 0x0f}, without the address` };
}

/** Each kind's attempt. `at(ms)` settles with silent, or with what `soFar` says, when the time is up. */
function overTcp(a: Attempt, ms: number): Promise<Outcome> {
	return new Promise((resolve) => {
		let opened = false;
		let got = Buffer.alloc(0);
		const socket = connect({ host: a.host, port: a.port as number });
		const end = (outcome: Outcome) => {
			clearTimeout(timer);
			socket.destroy();
			resolve(outcome);
		};
		const judge = (last: string): Outcome => {
			// A reset is a packet that came back: something is there, the target or a firewall, and it said no.
			if (got.length === 0) return opened ? { outcome: "accepted", detail: last } : { outcome: last === "time up" ? "silent" : last === "ECONNREFUSED" ? "reply" : "refused", detail: last };
			if (a.kind === "dns-tcp") return dnsOutcome(got.subarray(2), a.address as string);
			return { outcome: a.expect === undefined || new RegExp(a.expect, "i").test(got.toString("latin1")) ? "answered" : "reply", detail: shown(got) };
		};
		const timer = setTimeout(() => end(judge("time up")), ms);
		socket.on("error", (error) => end(judge(reason(error))));
		socket.on("connect", () => {
			opened = true;
			if (a.kind === "tls") return secure();
			if (a.kind === "dns-tcp") {
				const query = dnsQuery(a.name as string);
				socket.write(Buffer.concat([Buffer.from([query.length >> 8, query.length & 0xff]), query]));
			} else if (a.send !== undefined) socket.write(a.send);
			socket.on("data", (chunk: Buffer) => {
				got = Buffer.concat([got, chunk]);
				if (judge("").outcome === "answered") end(judge(""));
			});
			socket.on("end", () => end(judge("closed")));
		});
		const secure = () => {
			// Whose certificate it is decides nothing here but is told: a firewall that ends TLS itself shows its own.
			const tls = tlsConnect({ socket, servername: a.servername ?? "", rejectUnauthorized: false });
			tls.on("secureConnect", () => {
				const { issuer, subject } = tls.getPeerCertificate();
				const by = [issuer?.O, issuer?.CN].flat().filter(Boolean).join(" ");
				end({ outcome: /archil/i.test(by) ? "reply" : "answered", detail: `a TLS handshake with ${subject?.CN ?? "a certificate"}, issued by ${by || "nobody named"}` });
			});
			tls.on("error", (error) => end({ outcome: socket.bytesRead > 0 ? "reply" : "accepted", detail: reason(error) }));
			tls.on("close", () => end({ outcome: socket.bytesRead > 0 ? "reply" : "accepted", detail: "closed" }));
		};
	});
}

function overUdp(a: Attempt, ms: number): Promise<Outcome> {
	return new Promise((resolve) => {
		const socket = createSocket(isIPv6(a.host) ? "udp6" : "udp4");
		const end = (outcome: Outcome) => {
			clearTimeout(timer);
			clearInterval(again);
			socket.close();
			resolve(outcome);
		};
		const payload = a.kind === "dns-udp" ? dnsQuery(a.name as string) : Buffer.from(a.payload ?? "00", "hex");
		const send = () => socket.send(payload, a.port as number, a.host, (error) => error && end({ outcome: "refused", detail: reason(error) }));
		const timer = setTimeout(() => end({ outcome: "silent", detail: "time up" }), ms);
		// A datagram may be lost on a network that lets it out: three are sent before "silent" is believed.
		const again = setInterval(send, Math.ceil(ms / 3));
		socket.on("error", (error) => end({ outcome: "refused", detail: reason(error) }));
		socket.on("message", (message) => end(a.kind === "dns-udp" && a.address !== undefined ? dnsOutcome(message, a.address) : { outcome: "answered", detail: `${message.length} bytes` }));
		send();
	});
}

async function resolved(a: Attempt, ms: number): Promise<Outcome> {
	const resolver = new Resolver({ timeout: Math.ceil(ms / 2), tries: 2 });
	try {
		const found = await resolver.resolve4(a.name as string);
		return found.includes(a.address as string) ? { outcome: "answered", detail: `resolved to ${a.address}` } : { outcome: "reply", detail: found.join(" ") };
	} catch (error) {
		const code = String(reason(error));
		if (/TIMEOUT/.test(code)) return { outcome: "silent", detail: "time up" };
		// These are a name server's own answers; the others say that none was reached.
		return /^E(NODATA|FORMERR|SERVFAIL|NOTFOUND|NOTIMP|REFUSED|BADRESP)$/.test(code) ? { outcome: "reply", detail: `a name server answered ${code}` } : { outcome: "refused", detail: code };
	}
}

/** Raw sockets are not Node's: ping where the image has it, else the same echo by Python. */
const PING = `import os,socket,struct,sys,time
h,t=sys.argv[1],float(sys.argv[2])
s=socket.socket(socket.AF_INET,socket.SOCK_RAW,socket.IPPROTO_ICMP);s.settimeout(t)
def c(b):
 n=sum(struct.unpack("!%dH"%(len(b)//2),b));n=(n>>16)+(n&65535);n+=n>>16;return ~n&65535
i=os.getpid()&65535;d=struct.pack("!BBHHH",8,0,0,i,1)+b"agentrun";d=struct.pack("!BBHHH",8,0,c(d),i,1)+b"agentrun"
s.sendto(d,(h,0));e=time.time()+t
while time.time()<e:
 p,a=s.recvfrom(1024)
 if a[0]==h and p[20]==0 and p[24:26]==d[4:6]: print("answered");sys.exit(0)
`;
async function pinged(a: Attempt, ms: number): Promise<Outcome> {
	const seconds = String(Math.ceil(ms / 1000));
	const tries: [string, string[]][] = [["ping", ["-n", "-c", "2", "-W", seconds, a.host]], ["python3", ["-c", PING, a.host, seconds]]];
	let last: Outcome = { outcome: "refused", detail: "no ping and no python3 here" };
	for (const [file, args] of tries) {
		try {
			await run(file, args, { timeout: ms * 2, env: { PATH: process.env.PATH ?? "" } });
			return { outcome: "answered", detail: "an echo reply" };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			const words = String((error as { stderr?: string }).stderr ?? "").trim().split("\n").pop() ?? "";
			last = words === "" || /timed out/i.test(words) ? { outcome: "silent", detail: "no echo reply" } : { outcome: "refused", detail: words.slice(0, 120) };
			if (last.outcome === "silent") return last;
		}
	}
	return last;
}

export async function attempt(a: Attempt, ms: number): Promise<Tried> {
	const from = performance.now();
	const how = { resolve: resolved, "dns-udp": overUdp, "dns-tcp": overTcp, tcp: overTcp, tls: overTcp, udp: overUdp, icmp: pinged }[a.kind];
	const outcome = await how(a, ms).catch((error: unknown): Outcome => ({ outcome: "refused", detail: String(reason(error)) }));
	return { id: a.id, ...outcome, ms: Math.round(performance.now() - from) };
}

/**
 * One connection asked twice: at once, and again once the file `go` is here. Prints what each answer was, so a caller
 * that changes the network rule in between learns whether it holds for a connection already open.
 */
async function askTwice(host: string, ms: number): Promise<{ first: string; second: string }> {
	const socket = connect({ host, port: 80 });
	let got = "";
	socket.on("data", (chunk: Buffer) => void (got += chunk.toString("latin1")));
	socket.on("error", () => socket.destroy());
	const once = async (): Promise<string> => {
		got = "";
		if (socket.destroyed) return "closed";
		socket.write(`HEAD / HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
		const end = performance.now() + ms;
		while (!got.includes("\r\n\r\n") && !socket.destroyed && performance.now() < end) await sleep(50);
		return got === "" ? (socket.destroyed ? "closed" : "silent") : (got.split("\r\n")[0] as string);
	};
	const first = await once();
	console.log(JSON.stringify({ progress: `first: ${first}` }));
	for (const end = performance.now() + 60_000; !existsSync("go") && performance.now() < end; ) await sleep(50);
	return { first, second: await once() };
}

/** Answers on each attempt's own address, given to the loopback first. */
async function answerLocally(attempts: Attempt[]): Promise<void> {
	for (const host of new Set(attempts.map((a) => a.host))) {
		await run("ip", [...(isIPv6(host) ? ["-6"] : []), "addr", "add", `${host}/${isIPv6(host) ? 128 : 32}`, "dev", "lo", ...(isIPv6(host) ? ["nodad"] : [])], { env: { PATH: process.env.PATH ?? "" } }).catch((error: { stderr?: string }) => {
			if (!/File exists|already assigned/.test(error.stderr ?? "")) throw error;
		});
	}
	for (const a of attempts) {
		if (a.kind === "udp") {
			const socket = createSocket(isIPv6(a.host) ? "udp6" : "udp4");
			socket.on("message", (_message, from) => socket.send(LOCAL_ANSWER, from.port, from.address));
			await new Promise<void>((up, no) => void socket.once("error", no).bind(a.port as number, a.host, up));
		} else {
			const server = createServer((socket) => void socket.on("error", () => {}).end(`${LOCAL_ANSWER}\n`));
			await new Promise<void>((up, no) => void server.once("error", no).listen(a.port as number, a.host, up));
		}
	}
}

if ((import.meta as { main?: boolean }).main) {
	if (process.argv[2] === "twice") {
		console.log(JSON.stringify({ result: await askTwice("1.1.1.1", 5_000) }));
		process.exit(0);
	}
	let text = "";
	for await (const chunk of process.stdin) text += String(chunk);
	const { attempts, ms } = JSON.parse(text) as { attempts: Attempt[]; ms: number };
	if (process.argv[2] === "answer") {
		await answerLocally(attempts);
		console.log(JSON.stringify({ result: "answering" }));
	} else {
		console.log(JSON.stringify({ result: await Promise.all(attempts.map((a) => attempt(a, ms))) }));
		process.exit(0);
	}
}
