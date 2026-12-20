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
import type { BakedImage, ListedBake } from "../host.js";
import type { ComputerError } from "../result.js";

/** The seed's one label: the bake's name, the image's where the vendor names images. */
export const SEED_LABEL = "agentrun.seed";
/** The longest a seed lives: the vendor ends it then, whatever this process does. */
export const SEED_LIFETIME_MS = 300_000;
/** How long after a failed bake creates go on installing the daemon before one is tried again. */
export const BAKE_RETRY_MS = 600_000;
/** An image the vendor drops within this is not started from: it is baked again. */
export const BAKE_RENEW_MS = 3_600_000;
/** The longest a vendor's build of an image (MachineBake.build) is waited for: a build pulls its base and is minutes. */
export const BAKE_BUILD_MS = 1_200_000;

/** A bake's answer: the image, or why there is none. */
export type Baked = { ok: true; image: string } | { ok: false; error: Pick<ComputerError, "code" | "message"> };

/** What a key holds: the image made, the bake in flight, or the last failure. */
interface Entry {
	image?: string;
	/** The vendor's id of the image's build (BakedImage.build), where it has one. */
	build?: string;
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
export function bakedOf(key: string, now = Date.now()): string | undefined {
	const entry = BAKES.get(key);
	if (entry?.image === undefined) return undefined;
	return entry.expiresAt === undefined || entry.expiresAt - now > BAKE_RENEW_MS ? entry.image : undefined;
}

/**
 * The key's image, made at most once at a time: an image a create may start from (bakedOf) is the answer; a bake in
 * flight is waited for; a failure within BAKE_RETRY_MS is the answer again, with no bake; else make runs, and its image
 * (or its failure, told to failed once) is kept. make throws a failure's words.
 */
export function bakeOnce(key: string, make: () => Promise<BakedImage>, failed: (error: Pick<ComputerError, "code" | "message">) => void): Promise<Baked> {
	const entry = BAKES.get(key) ?? {};
	const image = bakedOf(key);
	if (image !== undefined) return Promise.resolve({ ok: true, image });
	if (entry.making !== undefined) return entry.making;
	if (entry.failure !== undefined && entry.failedAt !== undefined && Date.now() - entry.failedAt < BAKE_RETRY_MS) return Promise.resolve({ ok: false, error: entry.failure });
	const making = make().then(
		({ image: made, build, expiresAt }): Baked => {
			BAKES.set(key, { image: made, ...(build === undefined ? {} : { build }), ...(expiresAt === undefined ? {} : { expiresAt: expiresAt.getTime() }) });
			return { ok: true, image: made };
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

/**
 * The builds refused for the daemon they hold (refuse), each with its key: a set of `key image build` lines, the build
 * `*` (every build of the image) where the vendor gave the image no build id.
 */
const REFUSED = new Set<string>();

/**
 * The key's image refused for the daemon it holds: evicted, and its build remembered for this process whether or not
 * the vendor's copy was deleted, so a find or a build that answers that build again is never taken (refused), while a
 * new build under the same ref (Daytona builds under one name) is.
 */
export function refuse(key: string, image: string): void {
	const entry = BAKES.get(key);
	const build = entry?.image === image ? entry.build : undefined;
	evict(key, image);
	REFUSED.add(`${key} ${image} ${build ?? "*"}`);
}

/** Whether baked, as a find or a build answered it, is a build refused for key in this process (refuse). */
export const refused = (key: string, { image, build }: BakedImage): boolean => REFUSED.has(`${key} ${image} *`) || (build !== undefined && REFUSED.has(`${key} ${image} ${build}`));

/**
 * How long an old daemon build's image is kept past its last use (or its making, where the vendor reports no use) where
 * the vendor keeps images until deleted, when HostedOptions.bake gives no sweepAfterMs.
 */
export const BAKE_KEEP_MS = 7 * 86_400_000;

/**
 * Whether a bake's sweep reaches other groups' images of its prefix (HostedOptions.bake sweepOtherGroups): "off" (the
 * default) sweeps the bake's own group alone and reads no use; "dry-run" reads what it would delete in the others and
 * says each on onNote, deleting none of them; "on" deletes them. Other groups may be another deployment's (two servers
 * on one vendor account), so it is switched on by its own config change, never by a release.
 */
export type SweepOtherGroups = "off" | "dry-run" | "on";
export const SWEEP_OTHER_GROUPS: readonly SweepOtherGroups[] = ["off", "dry-run", "on"];

/** The most images of other groups one sweep takes (otherGroupsStale): the longest unused first, the rest left to the next bake's. */
export const OTHER_GROUPS_PER_SWEEP = 20;

/**
 * How long another group's newest image (the build its deployment starts from now) is kept past its last use (or its
 * making, where the vendor reports no use), whatever sweepAfterMs says: a deployment that made no computer for that
 * long pays one bake again, and none loses its current image in a quiet week.
 */
export const OTHER_GROUP_NEWEST_KEEP_MS = 30 * 86_400_000;

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const groupOf = (name: string) => name.slice(0, name.lastIndexOf("-"));

/**
 * The images of a listing (MachineBake.images) the adapter deletes: those of this bake's group alone (its prefix and
 * its account, host and image's 8 hex, then another daemon build's 12 hex, nothing else), never the current name or
 * image, and last used more than keepMs before now. One with no last use is kept. Answers their listed ids.
 */
export function staleBakes(listed: readonly ListedBake[], current: { name: string; image: string }, now = Date.now(), keepMs = BAKE_KEEP_MS): string[] {
	const ours = new RegExp(`^${escape(groupOf(current.name))}-[0-9a-f]{12}$`);
	return listed
		.filter(({ image, name, lastUsedAt }) => ours.test(name) && name !== current.name && image !== current.image && lastUsedAt !== undefined && now - lastUsedAt.getTime() > keepMs)
		.map(({ image }) => image);
}

/**
 * The images of other groups of the bake's prefix (`<prefix>-<8 hex>-<12 hex>`, the 8 hex not its own) a sweep with
 * sweepOtherGroups takes: only one the listing read no machine or pool runs from (inUse false) and with a last use,
 * one of a group's older builds last used more than keepMs before now, a group's newest more than
 * OTHER_GROUP_NEWEST_KEEP_MS (or keepMs, if longer); never the current name or image; at most OTHER_GROUPS_PER_SWEEP,
 * the longest unused first. A listing that read no use (inUse absent) gives none.
 */
export function otherGroupsStale(listed: readonly ListedBake[], current: { name: string; image: string }, now = Date.now(), keepMs = BAKE_KEEP_MS): ListedBake[] {
	const group = groupOf(current.name);
	const seed = new RegExp(`^${escape(groupOf(group))}-([0-9a-f]{8})-[0-9a-f]{12}$`);
	const own = group.slice(group.lastIndexOf("-") + 1);
	// Each other group's newest last use, from every image of it listed (in use or not).
	const newest = new Map<string, number>();
	for (const { name, lastUsedAt } of listed) {
		const of = seed.exec(name)?.[1];
		if (of !== undefined && lastUsedAt !== undefined) newest.set(of, Math.max(newest.get(of) ?? 0, lastUsedAt.getTime()));
	}
	return listed
		.filter(({ image, name, lastUsedAt, inUse }) => {
			const of = seed.exec(name)?.[1];
			if (of === undefined || of === own || name === current.name || image === current.image || inUse !== false || lastUsedAt === undefined) return false;
			const isNewest = lastUsedAt.getTime() >= (newest.get(of) ?? 0);
			return now - lastUsedAt.getTime() > (isNewest ? Math.max(OTHER_GROUP_NEWEST_KEEP_MS, keepMs) : keepMs);
		})
		.sort((a, b) => (a.lastUsedAt as Date).getTime() - (b.lastUsedAt as Date).getTime())
		.slice(0, OTHER_GROUPS_PER_SWEEP);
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
