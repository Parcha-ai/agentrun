// The slice of Archil's SDK the live checks call (the `disk` package, S = dist/src-*.mjs, T = dist/archil-*.d.mts at
// 1.15.1), wider than the provider's (../../archil.ts): fork, start, the network rule, port tokens and files are the
// checks' own subject, and the provider calls none of them. The client is made from the conformance module's settings
// (../archil-sandbox.ts), behind the same live switch.
import { ARCHIL } from "../../descriptors/archil.js";
import { vendorSdk } from "../../vendor-sdk.js";
import { ENV, settingsFromEnv } from "../archil-sandbox.js";
import { type Env, requireLive } from "../module-kit.js";

export interface LiveNetwork {
	egress?: { default?: string; allow?: unknown[]; deny?: unknown[]; [field: string]: unknown };
	[field: string]: unknown;
}

export interface LiveProcess {
	output: AsyncIterable<{ stream: "stdout" | "stderr"; data: Uint8Array }>;
	sendInput(data: Uint8Array): Promise<void>;
	closeStdin(): Promise<void>;
	kill(): Promise<void>;
	disconnect(): Promise<void>;
	wait(): Promise<{ status: string; exitCode?: number; exitReason?: string }>;
}

/** What createPortToken answers: the token is shown once, here. */
export interface LivePortToken {
	id: string;
	port: number;
	hostname: string;
	token: string;
}

/** A sandbox as the SDK gives one (T Sandbox): refresh() reads its fields again, in place. */
export interface LiveSandbox {
	id: string;
	name: string;
	status: string;
	labels: Record<string, string>;
	vcpuCount?: number;
	memSizeMiB?: number;
	maxTtlSeconds?: number;
	onTimeout?: string;
	exitReason?: string;
	readonly files: {
		uploadFile(source: Uint8Array | AsyncIterable<Uint8Array>, path: string, options?: { mode?: number }): Promise<void>;
		downloadFile(path: string, write: (chunk: Uint8Array) => void | Promise<void>): Promise<void>;
	};
	run(command: string, options?: { env?: Record<string, string>; collectOutput?: false }): Promise<LiveProcess>;
	refresh(): Promise<unknown>;
	start(options?: { wait?: boolean }): Promise<unknown>;
	stop(options?: { wait?: boolean }): Promise<unknown>;
	pause(options?: { wait?: boolean }): Promise<unknown>;
	resume(options?: { wait?: boolean }): Promise<unknown>;
	fork(options: { name: string; labels: Record<string, string>; wait: boolean }): Promise<LiveSandbox>;
	getNetwork(): Promise<LiveNetwork>;
	updateNetwork(network: LiveNetwork): Promise<LiveNetwork>;
	createPortToken(port: number, options?: { ttl?: string }): Promise<LivePortToken>;
	deletePortToken(token: string): Promise<void>;
	setTimeout(options: { timeoutSeconds?: number; idleTtlSeconds?: number }): Promise<unknown>;
	delete(): Promise<void>;
}

/** What create sends (T CreateSandboxRequest). The disk has no size here: Archil's API has no field for one. */
export interface LiveCreate {
	name: string;
	labels: Record<string, string>;
	baseImage: string;
	vcpuCount: number;
	memSizeMiB: number;
	maxTtlSeconds: number;
	idleTtlSeconds: number;
	onTimeout: "delete" | "pause";
	network?: LiveNetwork;
}

export interface LiveClient {
	sandboxes: {
		create(request: LiveCreate, options: { wait: boolean }): Promise<LiveSandbox>;
		get(id: string): Promise<LiveSandbox>;
		list(options?: { namePrefix?: string }): Promise<LiveSandbox[]>;
	};
}
export type LiveArchil = new (options: { apiKey: string; region: string; baseUrl?: string }) => LiveClient;

/** Archil's own public image: Node 24, Python 3, Docker and git are in it. Named, because the SDK's types and Archil's
 *  documentation name different defaults. */
export const ARCHIL_IMAGE = "ghcr.io/archil-data/sandbox";

/** Archil's own host names in a region: its API, and the port its disk clients dial. Both are public names. */
export function vendorHosts(region: string): { control: string; mount: string; mountPort: number } {
	const [cloud, ...rest] = region.split("-");
	const suffix = `green.${rest.join("-")}.${cloud}.prod.archil.com`;
	return { control: `control.${suffix}`, mount: `mount.${suffix}`, mountPort: 8100 };
}

export const DENY: LiveNetwork = { egress: { default: "deny" } };

/** Whether a rule denies everything: deny by default, with nothing allowed over it. */
export const deniesAll = (network: LiveNetwork): boolean => network.egress?.default === "deny" && !(Array.isArray(network.egress.allow) && network.egress.allow.length > 0);

export interface OpenedArchil {
	client: LiveClient;
	region: string;
}

/** The account's client. Refused without the live switch, unless it is only to list or sweep (`makes` false). */
export async function openArchil(env: Env, { makes, Archil }: { makes: boolean; Archil?: LiveArchil }): Promise<OpenedArchil> {
	if (makes) requireLive(env, ENV.live, "the live Archil checks make real sandboxes, which bill while they run", "a key for an account you can bill");
	const settings = settingsFromEnv(env);
	const apiKey = settings.apiKey as string;
	const region = settings.region as string;
	const Sdk = Archil ?? (await vendorSdk<{ Archil: LiveArchil }>(ARCHIL.label, "disk")).Archil;
	return { client: new Sdk({ apiKey, region }), region };
}

/** The HTTP status an SDK error carries; a call that got no answer at all has none. */
export const statusOf = (error: unknown): number | undefined => {
	const status = (error as { status?: unknown } | null)?.status;
	return typeof status === "number" ? status : undefined;
};
export const codeOf = (error: unknown): string | undefined => {
	const code = (error as { code?: unknown } | null)?.code;
	return typeof code === "string" ? code : undefined;
};

/** Whether the vendor may have done the call all the same: no HTTP answer, or a server error. A 4xx is a plain no. */
export const unknownResult = (error: unknown): boolean => {
	const status = statusOf(error);
	return status === undefined || status >= 500;
};

/** At most n characters, cut between words: a key cut in half would be one the redactor does not know. */
export const cut = (text: string, n: number): string => (text.length <= n ? text : text.slice(0, n).replace(/\S*$/, "..."));
/** The same from the end. */
export const tail = (text: string, n: number): string => (text.length <= n ? text : text.slice(-n).replace(/^\S*/, "..."));

/** An error in one line: its status, its code, its words. */
export function wordsOf(error: unknown): string {
	const marks = [statusOf(error), codeOf(error)].filter((mark) => mark !== undefined).join(" ");
	const words = error instanceof Error ? error.message : String(error);
	return cut((marks === "" ? words : `${marks}: ${words}`).replaceAll(/\s+/g, " "), 400);
}

/** A call that failed, with what it was: the vendor's own words rarely say. Its status and code are read as before. */
export class CallFailed extends Error {
	readonly status: number | undefined;
	readonly code: string | undefined;
	constructor(what: string, cause: unknown) {
		super(`${what} failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
		this.status = statusOf(cause);
		this.code = codeOf(cause) ?? codeOf((cause as { cause?: unknown } | null)?.cause);
	}
}

/** Whether the connection a sandbox's commands and files go over was lost: the SDK says so in words alone. What was sent
 *  over it may have been done. */
export const lostConnection = (error: unknown): boolean => /process connection|connection_closed/i.test(error instanceof Error ? error.message : String(error));

/** Cuts every secret it was told of from a text. Everything the checks print or write goes through one. */
export class Redactor {
	readonly #secrets = new Set<string>();
	add(...secrets: (string | undefined)[]): void {
		for (const secret of secrets) {
			if (secret === undefined || secret.length < 6) continue;
			this.#secrets.add(secret);
			// An Archil key is `key-` and its body: words that quote the body alone still give the key away.
			const body = secret.replace(/^key-/, "");
			if (body.length >= 6) this.#secrets.add(body);
		}
	}
	clean(text: string): string {
		let out = text;
		for (const secret of [...this.#secrets].sort((a, b) => b.length - a.length)) {
			for (const form of new Set([secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)])) out = out.replaceAll(form, "[secret]");
		}
		return out.replaceAll(/(x-archil-token["']?\s*[:=]\s*["']?|bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, "$1[secret]");
	}
}
