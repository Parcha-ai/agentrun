// The run's folder in a computer: the one path it is mounted at, the spec rule every provider's check() shares, and the
// shape a provider reads it back in. An Archil mount's token is a secret: no refusal, read-back or word here holds it.
import { realpathSync, statSync } from "node:fs";
import type { Refusal } from "./provider.js";

/**
 * Why epoch is not a claim epoch, in words, or undefined when it is one: a whole number from 0 to 2^53 - 1. It lives here,
 * not in labels.ts, so ./mount loads node built-ins alone; labels.ts takes it from here.
 */
export function epochProblem(epoch: unknown): string | undefined {
	if (typeof epoch === "number" && Number.isSafeInteger(epoch) && epoch >= 0) return undefined;
	return `an epoch must be a whole number from 0 to ${Number.MAX_SAFE_INTEGER}, not ${typeof epoch === "number" ? String(epoch) : JSON.stringify(epoch) ?? typeof epoch}`;
}

/** Where the run's folder is mounted in every computer. HOME is elsewhere (a Docker computer's is /work). */
export const WORKSPACE = "/workspace";

/**
 * The run's folder, at WORKSPACE. bind: a folder on the provider's host, bound in (the local Docker computer). archil:
 * the run's folder inside an Archil disk in its region, mounted in the computer with the disk's token (a remote
 * computer). sync: a plain directory the computer's user owns, with nothing mounted there; the runner holds the folder
 * and keeps a working copy there, pushed at claim and pulled back after every call that may change it, so the computer
 * holds no disk, region or token.
 */
export type MountSpec = { kind: "bind"; path: string } | { kind: "archil"; disk: string; region: string; folder: string; token: string; view?: boolean; viewToken?: string } | { kind: "sync" };
export type MountKind = MountSpec["kind"];
export const MOUNT_KINDS: readonly MountKind[] = ["bind", "archil", "sync"];

/**
 * A computer's mount as read back from the computer itself: its kind and where it comes from, never the token. `other`
 * is a mount at WORKSPACE the provider never makes (read-only, a volume), in words. An Archil mount also reads back
 * whether it holds the folder exclusively (no other client writes it) and the claim epoch it was made under: the
 * computer's agentrun.epoch label (labels.ts), since Archil's hold on a folder carries no epoch of its own. A synced
 * folder reads back the claim epoch alone, the same label's, as nothing in the computer carries one.
 */
export type MountReadBack =
	| { kind: "bind"; path: string }
	| { kind: "archil"; disk: string; region: string; folder: string; exclusive: boolean; epoch: number; view?: boolean }
	| { kind: "sync"; epoch: number }
	| { other: string };

const SHAPE = 'mount is { kind: "bind", path }, { kind: "archil", disk, region, folder, token } or { kind: "sync" }';
const FIELDS: Record<MountKind, readonly string[]> = { bind: ["kind", "path"], archil: ["kind", "disk", "region", "folder", "token", "view", "viewToken"], sync: ["kind"] };
const NAMES: Record<MountKind, string> = { bind: "a bind", archil: "an archil", sync: "a sync" };
const NUL = "a NUL byte cannot be passed to a mount";
const filled = (value: unknown): value is string => typeof value === "string" && value !== "";

/**
 * Mount kinds a provider's computers don't take though a caller would ask for them, each with why, in the one sentence
 * its refusal gives (Daytona's archil: Archil's client hangs on its sandboxes).
 */
export type Unmounted = Readonly<Partial<Record<MountKind, string>>>;

/**
 * The one mount rule, with no vendor call: no mount is no refusal; a kind the provider does not declare is refused in
 * words (the provider's own reason, `unmounted`, where it gives one); a bind's path is absolute, canonical (its own
 * realpath: what a provider reads back is what is bound), an existing directory on the host, with no NUL; an Archil
 * mount's disk, region, folder and token are non-empty strings with no NUL, the folder relative to the disk's root and
 * never above it; a synced folder has no field but its kind. Each refusal names a field, never an Archil value.
 */
export function checkMount(mount: unknown, declared: readonly MountKind[] | undefined, unmounted: Unmounted = {}): Refusal[] {
	if (mount === undefined) return [];
	const refuse = (message: string): Refusal[] => [{ field: "mount", message }];
	const given = typeof mount === "object" && mount !== null && !Array.isArray(mount) ? (mount as Record<string, unknown>) : undefined;
	const kind = given?.kind;
	if (given === undefined || !MOUNT_KINDS.includes(kind as MountKind)) return refuse(SHAPE);
	const takes = declared ?? [];
	if (!takes.includes(kind as MountKind)) {
		const why = unmounted[kind as MountKind];
		if (why !== undefined) return refuse(why);
		return refuse(
			takes.length === 0
				? `this provider declares no mount kind, so it mounts no run folder (capabilities().mount)`
				: `this provider does not take a mount of kind ${kind as string}; it takes ${takes.join(" or ")}`,
		);
	}
	const extra = Object.keys(given).find((field) => !FIELDS[kind as MountKind].includes(field) && given[field] !== undefined);
	if (extra !== undefined) return refuse(`mount.${extra} is not a field of ${NAMES[kind as MountKind]} mount`);
	const found = kind === "bind" ? bindRefusals(given.path) : kind === "archil" ? archilRefusals(given) : [];
	return found.map((message) => ({ field: "mount", message }));
}

function bindRefusals(path: unknown): string[] {
	if (!filled(path)) return ["mount.path is required: the run folder's absolute path on the host"];
	if (path.includes("\0")) return [`mount.path: ${NUL}`];
	if (!path.startsWith("/")) return [`mount.path must be absolute, not ${JSON.stringify(path)}`];
	let directory = false;
	let real: string | undefined;
	try {
		directory = statSync(path).isDirectory();
		real = realpathSync(path);
	} catch {
		directory = false;
	}
	if (!directory) return [`mount.path ${JSON.stringify(path)} is not a directory on the host`];
	if (real !== path) return [`mount.path ${JSON.stringify(path)} is not canonical: it resolves to ${JSON.stringify(real)}; give that path`];
	return [];
}

/** An Archil mount's refusals, by field: no value is ever in them, since the token may be in any field by mistake. */
function archilRefusals({ disk, region, folder, token, view, viewToken }: Record<string, unknown>): string[] {
	const found: string[] = [];
	if (view !== undefined && typeof view !== "boolean") found.push("mount.view is true or false: whether the workspace disk's shared folders are mounted read-only at /ws too");
	if (!filled(disk)) found.push("mount.disk is required: the Archil disk's name");
	else if (disk.includes("\0")) found.push(`mount.disk: ${NUL}`);
	if (!filled(region)) found.push("mount.region is required: the Archil disk's region");
	else if (region.includes("\0")) found.push(`mount.region: ${NUL}`);
	if (!filled(folder)) found.push("mount.folder is required: the run's folder inside the disk, relative to its root");
	else if (folder.includes("\0")) found.push(`mount.folder: ${NUL}`);
	else if (folder.startsWith("/")) found.push("mount.folder must be relative to the disk's root");
	else if (folder.split("/").includes("..")) found.push('mount.folder must stay inside the disk: no ".." part');
	if (!filled(token)) found.push("mount.token is required: the disk's token, a non-empty string");
	else if (token.includes("\0")) found.push(`mount.token: ${NUL}`);
	// The view (/ws) mounts with a read-only disk user of its own, never the folder's token.
	if (view === true) {
		if (!filled(viewToken)) found.push("mount.viewToken is required with mount.view: the token of a read-only disk user of its own, never mount.token");
		else if (viewToken.includes("\0")) found.push(`mount.viewToken: ${NUL}`);
		else if (viewToken === token) found.push("mount.viewToken is mount.token: the view mounts with a read-only disk user of its own");
	} else if (viewToken !== undefined) found.push("mount.viewToken goes only with mount.view");
	return found;
}

/**
 * What a provider reads back of a mount it made as asked: its kind and source, never the token. An Archil mount is
 * always exclusive, and it and a synced folder are read back under `epoch`, the computer's claim epoch. With no epoch,
 * or a value that is not one, either is `{ other }` in words: a folder under no claim, which no attach takes, never a
 * guessed epoch. A bind takes none.
 */
export function readBackOf(mount: MountSpec, epoch?: number): MountReadBack {
	if (mount.kind === "bind") return { kind: "bind", path: mount.path };
	const problem = epochProblem(epoch);
	if (mount.kind === "sync") return problem === undefined ? { kind: "sync", epoch: epoch as number } : { other: `a synced folder with no epoch to read it back under (${problem})` };
	if (problem !== undefined) return { other: `an Archil mount of ${mount.disk}:/${mount.folder} with no epoch to read it back under (${problem})` };
	return { kind: "archil", disk: mount.disk, region: mount.region, folder: mount.folder, exclusive: true, epoch: epoch as number, ...(mount.view === true ? { view: true } : {}) };
}
