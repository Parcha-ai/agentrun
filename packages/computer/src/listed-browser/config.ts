// What a browser in a sandbox of its own is started with (main.ts reads it from stdin, as one JSON object): the hosts it
// may reach, each with the addresses its maker resolved, the relay's secret, and when it ends. Everything here is refused
// in words before anything starts, and no refusal repeats the secret or the text it came in.
import { parseAllow } from "../docker/egress-proxy.js";
import { addressBytes, checkAddress } from "../docker/egress-table.js";

export interface ListedBrowserConfig {
	/** The only hosts it reaches, over HTTPS on port 443: exact names, each with the public addresses its proxy dials.
	 *  The sandbox resolves no name, so a name's address is the one its maker looked up. */
	only: { host: string; addresses: string[] }[];
	/** What a client of the DevTools relay shows: 43 to 128 base64url characters, so 256 random bits or more. */
	secret: string;
	/** When it ends, an ISO time within a day. */
	deadline: string;
	/** The page's size, in pixels: Chrome's window is higher, by its own bar (gate.ts sizePage). */
	window: { width: number; height: number };
}

const FIELDS = new Set(["only", "secret", "deadline", "window"]);
export const MAX_HOSTS = 64;
export const MAX_ADDRESSES = 16;
const MAX_LIFETIME_MS = 24 * 60 * 60_000;
const MAX_SIDE = 10_000;
const WINDOW = { width: 1280, height: 800 };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** One entry of `only`, or why it is refused. */
function hostOf(entry: unknown): { host: string; addresses: string[] } {
	if (!isObject(entry) || typeof entry.host !== "string" || !Array.isArray(entry.addresses) || Object.keys(entry).length !== 2) throw new Error("each entry of only is { host, addresses }");
	const [host, ...more] = parseAllow([entry.host]);
	if (host === undefined || more.length > 0 || host.startsWith("*.") || host.includes("/")) throw new Error(`only takes exact host names, not ${JSON.stringify(entry.host)}`);
	const { addresses } = entry;
	if (addresses.length === 0 || addresses.length > MAX_ADDRESSES) throw new Error(`${host} needs 1 to ${MAX_ADDRESSES} addresses`);
	for (const address of addresses) {
		if (typeof address !== "string" || addressBytes(address) === undefined) throw new Error(`${host} has ${JSON.stringify(address)}, which is not an address`);
		const verdict = checkAddress(address, []);
		if (!verdict.ok) throw new Error(`${host} has ${address}, which is not a public address (${verdict.class})`);
	}
	return { host, addresses: addresses as string[] };
}

/** The settings in `text`. Throws in words for anything else. */
export function configOf(text: string, now = Date.now()): ListedBrowserConfig {
	let given: unknown;
	try {
		given = JSON.parse(text);
	} catch {
		// JSON.parse's own words quote the text, which holds the secret.
		throw new Error("its settings are not JSON");
	}
	if (!isObject(given)) throw new Error("its settings are not a JSON object");
	for (const field of Object.keys(given)) if (!FIELDS.has(field)) throw new Error(`it takes no ${JSON.stringify(field)}`);
	if (!Array.isArray(given.only) || given.only.length === 0 || given.only.length > MAX_HOSTS) throw new Error(`only is a list of 1 to ${MAX_HOSTS} hosts: with none there is nothing it may reach`);
	const only = given.only.map(hostOf);
	if (new Set(only.map(({ host }) => host)).size !== only.length) throw new Error("only names a host twice");
	if (typeof given.secret !== "string" || !/^[A-Za-z0-9_-]{43,128}$/.test(given.secret)) throw new Error("secret is 43 to 128 base64url characters");
	const left = typeof given.deadline === "string" ? Date.parse(given.deadline) - now : Number.NaN;
	if (!(left > 0 && left <= MAX_LIFETIME_MS)) throw new Error("deadline is an ISO time from now to a day from now");
	const size = given.window ?? WINDOW;
	const side = (value: unknown) => Number.isInteger(value) && (value as number) >= 1 && (value as number) <= MAX_SIDE;
	if (!isObject(size) || Object.keys(size).length !== 2 || !side(size.width) || !side(size.height)) throw new Error(`window is { width, height }, each 1 to ${MAX_SIDE} pixels`);
	return { only, secret: given.secret, deadline: given.deadline as string, window: { width: size.width as number, height: size.height as number } };
}
