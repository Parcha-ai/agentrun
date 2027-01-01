import type { ComputerRef } from "./provider.js";

/** An expected outcome: a value, or an error in words. Expected failures are results, not throws. */
export type Result<T, E = ComputerError> = { ok: true; value: T } | { ok: false; error: E };

export type ComputerErrorCode =
	| "gone"
	| "refused"
	| "timeout"
	| "aborted"
	| "not_found"
	| "invalid"
	| "unsupported"
	| "denied"
	| "limit"
	| "exists"
	| "not_dir"
	| "is_dir"
	| "stale"
	// testConnection's: a key the vendor refused, and a vendor not reached.
	| "unauthorized"
	| "unreachable"
	// No daemon binary on this machine where the provider reads it (an unbuilt checkout, a broken install): never the
	// vendor's doing, and no retry finds one.
	| "no_daemon"
	// The daemon a machine fetched is not the one this release expects (its sha256 differs): the server that serves it runs
	// another release than this one, as mid-rollout. Never the vendor's doing, and no machine started again finds a match.
	| "daemon_mismatch"
	// The machine runs, but a part of it a run needs did not answer within its bound (an Archil folder's helper asked to
	// sync). Neither the vendor's refusal nor its failure: a new machine usually answers.
	| "not_ready"
	// The vendor answered with a failure of its own (its API, its CLI, its device): `vendor` names which.
	| "vendor";

/** How many lines nobody asked for, and how many bytes of them (client.ts). */
export type UnaskedSent = { readonly lines: number; readonly bytes: number };

/**
 * The entries of a synced folder a sync left out because no sync can keep them: `count` of them, `named` the first few,
 * `entries` with all that was listed under them. `path`: relative to the folder, as the computer has it, so a program's own
 * text: shown only once its reader's secrets are cut from it, and never on a log line. `reason`: `name`, no sink takes its
 * name (folderPathProblem says why); `unreadable`, a folder the computer's user can't read, whose saved files stay as saved; `file` or
 * `folder`, what the sink holds in its place, kept with every other delete until the rest are mended.
 */
export interface Unkept {
	readonly count: number;
	readonly entries: number;
	readonly named: readonly { readonly path: string; readonly dir: boolean; readonly reason: "name" | "unreadable" | "unlisted" | "too_long" | "file" | "folder" }[];
}

export interface ComputerError {
	code: ComputerErrorCode;
	message: string;
	/** With code vendor: the provider whose vendor failed (docker, daytona, ...), its descriptor's id. */
	vendor?: string;
	/** The computer is still being paused, so it was left as it is: it can be resumed or deleted once the pause ends. */
	readonly parking?: true;
	/**
	 * With code gone. provider_deleted: the provider confirmed the machine was deleted or is being deleted. not_connected:
	 * there was no connection to the computer when the call was made, so the call was never sent. The machine may be there
	 * all the same, and a new connection (or the machine's own next dial) may reach it.
	 */
	readonly goneReason?: "provider_deleted" | "not_connected";
	/**
	 * With code gone: the connection was ended here because the computer sent lines nobody asked for, past UNASKED_LINES or
	 * UNASKED_BYTES (client.ts). A caller connects to it again once at most, and makes no computer in its place.
	 */
	readonly unasked?: true;
	/** The lines nobody asked for that the connection brought before it ended, when it brought any: with code gone, and on
	 *  what a connect says of a daemon that ended so before its hello. */
	readonly unaskedSent?: UnaskedSent;
	/**
	 * What a connect or an attach that failed read of the machine, for a caller that decides whether to wait for it, give
	 * it up, or leave it alone (never read from the words). failed: its vendor says it failed. stopped: it is there and
	 * does not run, and nothing here starts it again. paused: it is there with its memory, and an attach runs it again.
	 * starting: it does not run yet. other: the id is not this computer's now, or its labels, its owner, its daemon or its
	 * folder do not match, or another claim holds it: never this caller's to delete.
	 */
	readonly standing?: "failed" | "stopped" | "paused" | "starting" | "other";
	/**
	 * With standing other: the run's folder alone did not read back in it as its create recorded; its id, labels, deadline,
	 * daemon and network did. So it is the computer that was asked for, and a caller that made it may end it.
	 */
	readonly folderOnly?: true;
	/**
	 * How the way to a computer its vendor says runs turned a connect away. connection: nothing took the connection.
	 * device: it was taken, and no device showed on it. locked: the device did not open. For a log line, and for a caller
	 * that may ask for a new way (ComputerProvider.renewLine).
	 */
	readonly refusal?: "connection" | "device" | "locked";
	/**
	 * With code refused: the provider's machines dial in to this server, and it can't take their dial, so no machine was
	 * made or billed. `relay`: the runner runs in a process of its own and relays no machine's socket; `public_url`: the
	 * server has no public https address. The server's setup, not the vendor's failure nor the run's: its fix is the
	 * operator's (the message names it).
	 */
	readonly serverLacks?: "relay" | "public_url";
	/**
	 * With code refused: the provider refused the spec itself, before any call to the vendor (its check: an image, a
	 * network form, labels that don't fit what the vendor keeps), so no machine was made or billed. The same spec is
	 * refused the same way on every try: what changes the answer is the spec, never a new machine.
	 */
	readonly spec?: true;
	/**
	 * A machine this create made may still be running: the provider gave up on it (gone, not found, a step that failed) and
	 * its delete did not take, so it ends at its deadline. A caller never starts another machine for the same request on
	 * this answer: a vendor's listing can show the first a moment late, and two would run and bill at once.
	 * On an attach or a delete: a running computer on a shared disk could not save, so files in it may be nowhere else. It
	 * was not deleted, and a caller neither ends it nor starts another on the same folder: a later delete saves first.
	 */
	readonly left?: true;
	/**
	 * The vendor could not make the image a create starts from, which it does before it makes any machine: so none was made,
	 * and none can land after this answer.
	 */
	readonly noImage?: true;
	/**
	 * With code timeout: the machine this create made and gave up on before anything was put in it (CreateContext.startWithinMs),
	 * its delete not asked yet: that is the caller's, by this ref. Said from what the provider itself sent, never from the
	 * vendor's word for the machine's state: its create request held no token, key, folder or volume, and nothing was sent
	 * after it, nor will be, though it comes up later. So a caller may start one other machine beside it.
	 */
	readonly unstarted?: ComputerRef;
	/**
	 * The HTTP status the vendor's API answered with, where the failure is that answer (hosted/rest.ts, orgo-channel.ts):
	 * absent where no answer came (a socket not opened, a bound passed) or the provider has no HTTP API. A caller reads
	 * whether the vendor's own server answered from it (a 500) or a gateway did for it (a 502), never from the words.
	 */
	readonly status?: number;
	/**
	 * With code limit: the vendor's API kept answering its rate limit (a 429 that is no capacity or quota of the
	 * account's) past the waits the call had. Its window moves on in seconds, so the same call goes through shortly: a
	 * caller tells it from capacity by this, never by the words.
	 */
	readonly rateLimited?: true;
	/**
	 * A sink's answer to a file (SyncSink.put, putStream): its check ran out of a time it had whole, so the same bytes
	 * would again. The sync does not send the file again until it changes.
	 */
	readonly untilChanged?: true;
	/**
	 * A sync whose every failure is a file refused `untilChanged`: `paths`, those files, relative to the folder. All else
	 * landed but deletes, which wait. `found`: one of them was refused by this sync. `links`: the folder holds links, so
	 * two paths may be one file. With code limit, a sync of a folder over a cap that saved what fits: `left` answers
	 * whether a path is of what it left out or holds some of it, `leftEntries` how many are, `found` says it left out more than the sync before.
	 * `packedNames` names omissions from a packed save. `packedPrevious` says which previous copies survived, or that the index was unreadable.
	 * `unkept`: entries left out whatever the caps, `left` and `found` as with a cap (code refused where nothing is over one).
	 */
	readonly unsaved?: { readonly paths: readonly string[]; readonly left?: (path: string) => boolean; readonly leftEntries?: number; readonly packedNames?: string; readonly packedPrevious?: { readonly kept: string } | "unreadable"; readonly unkept?: Unkept; readonly found?: true; readonly links?: true };
	/** With a sync some of whose changes did not land: the first of them, each its path and why. With `keepAnswer` and none named, why the sync failed. A program's own text. */
	readonly unlanded?: readonly string[];
	/** The folder's last sync, made once more, still passed over what a folder holds: files in it may be missing. */
	readonly changing?: true;
	/** With code limit, the concurrent sessions the account allows, when the provider reported it. */
	readonly sessionLimit?: number;
	/**
	 * With a save that failed after a call asked with `keepAnswer` (syncingClient): that call's own answer, so what a
	 * command printed and how it ended are not lost with the save. It holds output as the program wrote it, so it goes
	 * only where a good answer's output would. Across the run's channel a result is plain data and this a plain field:
	 * log the error's code and words, never the result.
	 */
	readonly answer?: unknown;
	/** With a releaseOlder that is incomplete: the run's computers whose delete failed, none of them an agent's own. */
	readonly undeleted?: readonly Undeleted[];
}

/** A computer whose delete failed, with `code`. `left`: it was held back, as files in it are not saved (ComputerError.left). */
export interface Undeleted {
	readonly ref: ComputerRef;
	readonly code: ComputerErrorCode;
	readonly left?: true;
}

export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });
/** Whether the connection `error` ended had brought a line nobody asked for. */
export const broughtUnasked = (error: ComputerError): boolean => error.unasked === true || error.unaskedSent !== undefined;
/** `failed`, a connect's own words for the end `error`, with the lines nobody asked for that the connection had brought. */
export const withBrought = (failed: Result<never>, error: ComputerError): Result<never> =>
	failed.ok || error.unaskedSent === undefined ? failed : { ok: false, error: { ...failed.error, unaskedSent: error.unaskedSent } };
export const fail = (code: ComputerErrorCode, message: string): Result<never> => ({ ok: false, error: { code, message } });
/** A failure the vendor answered with: code vendor, the vendor named by its provider's id. */
export const vendorFail = (vendor: string, message: string): Result<never> => ({ ok: false, error: { code: "vendor", vendor, message } });
/** An error of a code a provider computed: with code vendor, vendor names it. */
export const errorOf = (code: ComputerErrorCode, message: string, vendor: string): ComputerError => (code === "vendor" ? { code, vendor, message } : { code, message });
/** A provider module's fail: an error with code vendor names `vendor`, the provider's id. */
export const failFor =
	(vendor: string) =>
	(code: ComputerErrorCode, message: string): Result<never> => ({ ok: false, error: errorOf(code, message, vendor) });
/** `error` in new words. The vendor and gone reason stay with their respective codes; the status the vendor answered with
 *  stays. */
export const failAs = (error: ComputerError, message: string, code: ComputerErrorCode = error.code): Result<never> => ({
	ok: false,
	error: {
		code,
		...(code === "vendor" && error.vendor !== undefined ? { vendor: error.vendor } : {}),
		message,
		...(code === "gone" && error.code === "gone" && error.goneReason !== undefined ? { goneReason: error.goneReason } : {}),
		...(code === "gone" && error.code === "gone" && error.unasked === true ? { unasked: true as const } : {}),
		...(error.unaskedSent !== undefined ? { unaskedSent: error.unaskedSent } : {}),
		...(error.status !== undefined ? { status: error.status } : {}),
		...(code === "limit" && error.rateLimited === true ? { rateLimited: true as const } : {}),
		...(code === "limit" && error.sessionLimit !== undefined ? { sessionLimit: error.sessionLimit } : {}),
		...(code === "refused" && error.code === "refused" && error.spec === true ? { spec: true as const } : {}),
		// A machine left running stays said whatever the words or code over it: no caller may start another beside it.
		...(error.left === true ? { left: true as const } : {}),
		...(error.unstarted !== undefined ? { unstarted: error.unstarted } : {}),
		...(error.parking === true ? { parking: true as const } : {}),
		...(error.standing !== undefined ? { standing: error.standing } : {}),
		...(error.refusal !== undefined ? { refusal: error.refusal } : {}),
	},
});

/** `failed`, a refused create, marked as the provider's refusal of the spec itself (ComputerError.spec). */
export const specRefused = <T>(failed: Result<T>): Result<T> => (failed.ok || failed.error.code !== "refused" ? failed : { ok: false, error: { ...failed.error, spec: true } });

/** What syncingClient says beside a call's own answer (its value's `note`): the files of the folder not saved, or none. */
export const noteOf = (value: unknown): string | undefined => {
	const note = (value as { note?: unknown } | null | undefined)?.note;
	return typeof note === "string" && note !== "" ? note : undefined;
};
