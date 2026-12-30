// The Archil account a listed browser is made in, for the archil-browser provider's tests: the stand-in for Archil's SDK
// (fake-archil-sandbox.mjs), whose sandboxes hold the browser image's one command. That command reads its settings through
// the image's own reader (listed-browser/config.ts) and starts the image's own relay, on this machine's loopback, so a
// wrong secret or path is refused by the code that refuses it in a sandbox. `fetch` is Archil's edge in front of each
// port: it asks for the port's token and passes the request to the sandbox's relay. No Chrome runs: `cdp` plays one.
import { configOf } from "../dist/listed-browser/config.js";
import { startDevToolsRelay } from "../dist/listed-browser/devtools-relay.js";
import { fakeArchil, KEY, REGION } from "./fake-archil-sandbox.mjs";
import { browsers, cdpDialer } from "./fake-browser.mjs";

const LOOPBACK = "127.0.0.1"; // key-gate: loopback-rule these tests' own servers
export const PROGRAM = "/usr/local/sbin/agentrun-browser";
export const ADDRESS = "93.184.215.14";
export const LIVE_ENV = { AGENTRUN_COMPUTER_LIVE_ARCHIL_BROWSER: "1", COMPUTER_ARCHIL_BROWSER_API_KEY: KEY, COMPUTER_ARCHIL_BROWSER_REGION: REGION, COMPUTER_ARCHIL_BROWSER_IMAGE: "ghcr.io/parcha-ai/agentrun-browser:0123456789ab" };

/**
 * knobs: start (a function of { settings, sandbox } that answers the command's exit in place of the browser's own start),
 * keys (the API keys the account takes; default any), and the fake browser's title and navigate (fake-browser.mjs).
 */
export function fakeArchilBrowsers(knobs = {}) {
	/** Each browser started, by its sandbox's id: its settings as the image read them, and its relay. */
	const started = new Map();
	const known = browsers();
	const dialer = cdpDialer(known, knobs);
	const vendor = fakeArchil({
		...(knobs.keys === undefined ? {} : { keys: knobs.keys }),
		programs: {
			[PROGRAM]: async ({ argv, stdin, sandbox }) => {
				if (argv.length !== 2 || argv[1] !== "start") return { exitCode: 1, stderr: "usage" };
				if (started.has(sandbox.id)) return { exitCode: 1, stdout: `${JSON.stringify({ failed: "a browser was started here before" })}\n` };
				const settings = configOf(stdin);
				if (knobs.start) return knobs.start({ settings, sandbox });
				const relay = await startDevToolsRelay({ host: LOOPBACK, port: 0, secret: settings.secret, devtools: { port: 1, path: () => undefined } });
				started.set(sandbox.id, { settings, relay });
				return { stdout: `${JSON.stringify({ ready: true, port: 8722 })}\n` };
			},
		},
	});
	/** Every request that came to the edge: the sandbox asked for and the status answered. */
	const asked = [];
	const edge = async (url, init) => {
		const [, id, path] = /^https:\/\/8722-([0-9a-f-]{36})\.aws-us-east-1\.archil\.app(\/.*)$/.exec(url) ?? [];
		const sandbox = vendor.records.get(id);
		if (sandbox?.status !== "running") return new Response(null, { status: 404 });
		const token = new Headers(init.headers).get("x-archil-token")?.replace(/^port-secret-/, "");
		if (sandbox.tokens.get(token)?.port !== 8722) return new Response(null, { status: 401 });
		const relay = started.get(id)?.relay;
		if (relay === undefined || relay.closed) return new Response(null, { status: 502 });
		return fetch(`http://${LOOPBACK}:${relay.port}${path}`, init);
	};
	return {
		...vendor,
		vendor,
		started,
		asked,
		fetch: async (url, init = {}) => {
			const answer = await edge(url, init);
			asked.push({ id: /8722-([0-9a-f-]{36})/.exec(url)?.[1], status: answer.status });
			return answer;
		},
		resolve: async () => [ADDRESS],
		/** The browser in a sandbox ends by itself: its relay with it, the sandbox running on. */
		crash: async (id) => {
			const { relay } = started.get(id);
			relay.closed = true;
			await relay.close();
		},
		cdp: (url, options) => {
			known.add(url, () => {
				const id = /^wss:\/\/8722-([0-9a-f-]{36})\./.exec(url)?.[1];
				return vendor.records.get(id)?.status === "running" && options.headers?.["x-agentrun-browser-secret"] === started.get(id)?.settings.secret;
			});
			return dialer.dial(url);
		},
		dialed: dialer.dialed,
		close: async () => {
			vendor.cleanup();
			await Promise.all([...started.values()].map(({ relay }) => relay.close().catch(() => undefined)));
		},
	};
}
