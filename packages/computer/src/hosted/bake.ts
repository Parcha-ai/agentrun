// Images with the daemon baked in, kept in this process. A host with a bake hook (MachineHost.bake) makes one per
// account, image and daemon: the adapter installs the daemon in a seed machine made for that alone (no computer's
// labels, no network, nothing started, at most SEED_LIFETIME_MS to live), the host snapshots it, and the seed is deleted
// by its id (provider.ts #seed). A create then starts its computer as a new machine from the image, with no upload and no
// install: the daemon there is read back and held to the create's sha256 before init starts (scripts.ts verify, ready).
//
// The cache is the module's, not a provider's: serve makes a provider per claim, and every provider of the process over
// one account shares its images. A key is the account's scope with the host, image and daemon (bakeKey): another
// account, image or daemon build is another key, so an image is never named by a create it was not made for.
//
// A bake's name is the account, host and image's hash with the daemon's sha256 (provider.ts #bakeName), so a process
// that starts again asks the vendor for it first (MachineBake.find) and makes no other: one image per account, image and
// daemon build at the vendor, whatever the restarts.
import { createHash } from "node:crypto";
import type { BakedImage } from "../host.js";
import type { ComputerError } from "../result.js";

/** The seed's one label: the bake's name, the image's where the vendor names images. */
export const SEED_LABEL = "agentrun.seed";
/** The longest a seed lives: the vendor ends it then, whatever this process does. */
export const SEED_LIFETIME_MS = 300_000;
/** How long after a failed bake creates go on installing the daemon before one is tried again. */
export const BAKE_RETRY_MS = 600_000;
/** An image the vendor drops within this is not started from: it is baked again. */
export const BAKE_RENEW_MS = 3_600_000;

/** A bake's answer: the image (whether it boots: BakedImage), or why there is none. */
export type Baked = { ok: true; image: string; boots?: boolean } | { ok: false; error: Pick<ComputerError, "code" | "message"> };

/** The image a create starts from: its ref, and whether it runs the create's ready itself (BakedImage.boots). */
export interface BakedRef {
	image: string;
	boots?: boolean;
}

/** What a key holds: the image made, the bake in flight, or the last failure. */
interface Entry {
	image?: string;
	boots?: boolean;
	/** When the vendor drops the image, in ms since the epoch: none, never. */
	expiresAt?: number;
	making?: Promise<Baked>;
	failedAt?: number;
	failure?: Pick<ComputerError, "code" | "message">;
}

const BAKES = new Map<string, Entry>();

/** The key of one account's image of one daemon: a hash of its parts, each on its own line. */
export const bakeKey = (parts: readonly string[]): string => createHash("sha256").update(parts.join("\n")).digest("hex");

/** The image a create starts from: one made, which the vendor keeps past BAKE_RENEW_MS from now; else none. */
export function bakedOf(key: string, now = Date.now()): BakedRef | undefined {
	const entry = BAKES.get(key);
	if (entry?.image === undefined) return undefined;
	if (entry.expiresAt !== undefined && entry.expiresAt - now <= BAKE_RENEW_MS) return undefined;
	return { image: entry.image, ...(entry.boots === true ? { boots: true } : {}) };
}

/**
 * The key's image, made at most once at a time: an image a create may start from (bakedOf) is the answer; a bake in
 * flight is waited for; a failure within BAKE_RETRY_MS is the answer again, with no bake; else make runs, and its image
 * (or its failure, told to failed once) is kept. make throws a failure's words.
 */
export function bakeOnce(key: string, make: () => Promise<BakedImage>, failed: (error: Pick<ComputerError, "code" | "message">) => void): Promise<Baked> {
	const entry = BAKES.get(key) ?? {};
	const baked = bakedOf(key);
	if (baked !== undefined) return Promise.resolve({ ok: true, ...baked });
	if (entry.making !== undefined) return entry.making;
	if (entry.failure !== undefined && entry.failedAt !== undefined && Date.now() - entry.failedAt < BAKE_RETRY_MS) return Promise.resolve({ ok: false, error: entry.failure });
	const making = make().then(
		({ image: made, expiresAt, boots }): Baked => {
			const booting = boots === true ? { boots: true } : {};
			BAKES.set(key, { image: made, ...booting, ...(expiresAt === undefined ? {} : { expiresAt: expiresAt.getTime() }) });
			return { ok: true, image: made, ...booting };
		},
		(error: unknown): Baked => {
			const failure = failureOf(error);
			BAKES.set(key, { failedAt: Date.now(), failure });
			failed(failure);
			return { ok: false, error: failure };
		},
	);
	BAKES.set(key, { ...entry, making });
	return making;
}

/** The key's image dropped, when it is still image: no create starts from it again, and the next bakes anew. */
export function evict(key: string, image: string): void {
	if (BAKES.get(key)?.image === image) BAKES.delete(key);
}

/** A step of a bake that failed with a Result's error: thrown by make, kept as it is. */
export class BakeFailed extends Error {
	readonly failure: Pick<ComputerError, "code" | "message">;
	constructor(failure: Pick<ComputerError, "code" | "message">) {
		super(failure.message);
		this.failure = { code: failure.code, message: failure.message };
	}
}

/** A bake's failure as a code and words: a BakeFailed's own, anything else the vendor's. */
function failureOf(error: unknown): Pick<ComputerError, "code" | "message"> {
	if (error instanceof BakeFailed) return error.failure;
	return { code: "vendor", message: error instanceof Error ? error.message : String(error) };
}
