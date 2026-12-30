// The gate of a browser in a sandbox of its own: the process that holds its only way out (browser-egress.ts, its list's
// hosts on port 443 and nothing else) and its only way in (devtools-relay.ts). It runs as a user of its own, never the
// browser's, so a page that breaks out of Chrome can neither change the list, nor read the secret from this process's
// memory, files or /proc, nor end it. main.ts starts it, before Chrome, as
//
//	node gate.js <directory> <relay host> <relay port> <Chrome's debugging port>
//
// with its settings on stdin, the secret among them: arguments and environments are where a secret would be read. It says
// `{"proxy": <url>, "relay": <port>}` once both listen, `{"ready": true}` once Chrome's DevTools answer and its page has
// its size, and `{"failed"}` with why otherwise. It ends with its stdin, which main.ts holds open: a gate never outlives its supervisor.
import { isIPv6 } from "node:net";
import { join } from "node:path";
import { startBrowserEgress } from "../browser-egress.js";
import { answeringPath } from "../chrome.js";
import type { EgressLookup } from "../docker/egress-proxy.js";
import { isCommand } from "../entry.js";
import type { ListedBrowserConfig } from "./config.js";
import { startDevToolsRelay } from "./devtools-relay.js";

export type GateSettings = Pick<ListedBrowserConfig, "only" | "secret" | "window">;
export type GateLine = { proxy: string; relay: number } | { ready: true } | { failed: string };

/** Names resolve to the addresses their maker gave, and to nothing else: no DNS question is ever asked. */
export function givenAddresses(only: GateSettings["only"]): EgressLookup {
	const known = new Map(only.map(({ host, addresses }) => [host, addresses.map((address) => ({ address, family: isIPv6(address) ? 6 : 4 }))]));
	return (hostname, _options, callback) => {
		const found = known.get(hostname.toLowerCase().replace(/\.$/, ""));
		if (found) callback(null, found);
		else callback(Object.assign(new Error(`${hostname} is not listed`), { code: "ENOTFOUND" }), []);
	};
}

/**
 * Makes a page in the window Chrome opened `width` x `height` pixels, and so every tab made after it there: --window-size is
 * the outer window's, which Chrome's own bar takes some of and which is never under 500 wide. It sizes a new tab and closes
 * the first, where alone Chrome also shows a bar about the fence's flags: a window sized with that one gives later tabs a
 * page higher by it. False while there is no page yet; throws in words when Chrome refuses.
 */
async function sizePage(url: string, { width, height }: GateSettings["window"]): Promise<boolean> {
	const refused = (why: string) => new Error(`Chrome could not make its page ${width}x${height} pixels (${why})`);
	const socket = new WebSocket(url);
	const closed = new Promise<never>((_, failed) => (socket.onerror = socket.onclose = () => failed(refused("its DevTools socket closed"))));
	closed.catch(() => undefined);
	/** One command at a time and no events asked for, so the next message is its answer. */
	const ask = async (method: string, params = {}): Promise<Record<string, unknown>> => {
		const answer = new Promise<MessageEvent>((done) => (socket.onmessage = done));
		socket.send(JSON.stringify({ id: 1, method, params }));
		const { result, error } = JSON.parse(String((await Promise.race([answer, closed])).data)) as { result: Record<string, unknown>; error?: { message: string } };
		if (error) throw refused(`${method}: ${error.message}`);
		return result;
	};
	try {
		await Promise.race([new Promise((done) => (socket.onopen = done)), closed]);
		const { targetInfos } = (await ask("Target.getTargets")) as { targetInfos: { targetId: string; type: string }[] };
		const first = targetInfos.find(({ type }) => type === "page");
		if (first === undefined) return false;
		const { targetId } = await ask("Target.createTarget", { url: "about:blank" });
		const { windowId } = await ask("Browser.getWindowForTarget", { targetId });
		await ask("Browser.setContentsSize", { windowId, width, height });
		await ask("Target.closeTarget", { targetId: first.targetId });
		return true;
	} finally {
		socket.close();
	}
}

export async function openGate({ only, secret, window: size }: GateSettings, dir: string, relay: { host: string; port: number }, devtoolsPort: number, say: (line: GateLine) => void): Promise<void> {
	const egress = await startBrowserEgress({
		socketPath: join(dir, "egress.sock"),
		logPath: join(dir, "egress.log"),
		allow: only.map(({ host }) => host),
		ports: [443],
		lookup: givenAddresses(only),
	});
	let path: string | undefined;
	const devtools = await startDevToolsRelay({ ...relay, secret, devtools: { port: devtoolsPort, path: () => path } });
	say({ proxy: egress.url, relay: devtools.port });
	// Read once, before any page has loaded: main.ts bounds the wait.
	for (;;) {
		const found = await answeringPath(devtoolsPort);
		// The page has its size before the relay knows the path, so before any client can open another.
		if (found !== null && /^\/devtools\/browser\/[A-Za-z0-9-]{1,64}$/.test(found) && (await sizePage(`ws://127.0.0.1:${devtoolsPort}${found}`, size))) { // key-gate: loopback-rule the sandbox's Chrome listens on its loopback alone
			path = found;
			return say({ ready: true });
		}
		await new Promise((done) => setTimeout(done, 100));
	}
}

if (isCommand(import.meta)) {
	const [dir, host, port, devtoolsPort] = process.argv.slice(2);
	const say = (line: GateLine) => void process.stdout.write(`${JSON.stringify(line)}\n`);
	process.stdout.on("error", () => process.exit(1));
	process.umask(0o077);
	let text = "";
	let opened = false;
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (chunk: string) => {
		if (opened) return;
		text += chunk;
		if (!text.includes("\n")) return;
		opened = true;
		// main.ts checked them (configOf).
		openGate(JSON.parse(text) as GateSettings, dir as string, { host: host as string, port: Number(port) }, Number(devtoolsPort), say).catch((error: unknown) => {
			say({ failed: (error as Error).message });
			process.exit(1);
		});
		text = "";
	});
	process.stdin.once("end", () => process.exit(0));
	process.stdin.once("error", () => process.exit(0));
}
