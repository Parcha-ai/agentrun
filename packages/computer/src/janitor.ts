// The janitor: ends computers whose deadline has passed, for a provider whose vendor does not end them itself; and, on a
// takeover, the run's computers of an older claim.
import { epochOf, epochProblem, ownerOf, RUN_LABEL, RUN_ROLE_LABEL, RUN_SERVER_LABEL, runProblem } from "./labels.js";
import type { ReleaseContext, CallContext, ComputerCapabilities, ComputerInfo, ComputerOwner, ComputerProvider, ComputerRef } from "./provider.js";
import { type ComputerError, fail, failAs, ok, type Result, type Undeleted } from "./result.js";

export interface SweepOptions {
	/** Only computers with all of these labels; default every computer the provider made. */
	labels?: Record<string, string>;
	/** The time to compare deadlines with; default now. */
	now?: Date;
	/** A run the caller knows is over, even if its computer's deadline is ahead. */
	runEnded?: (info: ComputerInfo) => boolean;
	/** First refused delete by name, in milliseconds since epoch. Reuse for the same listing scope only. */
	firstRefused?: Map<string, number>;
	/**
	 * Whether an owner is gone, by the owner the computer carries (its agent, and its server when it names one): the
	 * caller's answer (serve's: its own agent that no longer exists; another server's owner is never gone to it). An
	 * agent's computer whose owner is gone is deleted; without this, no owner counts as gone.
	 */
	ownerGone?: (owner: ComputerOwner) => boolean | Promise<boolean>;
	/**
	 * Whether a leftover (sweepLeftovers: a part a computer left behind), by the labels it carries, is the caller's to
	 * remove; default every one with `labels`. A caller that shares the provider's host with another (serve: a run of
	 * this store) answers true for its own alone.
	 */
	mine?: (labels: Record<string, string>) => boolean | Promise<boolean>;
	/** Opt in to recovery on a vendor-lifetime provider. Delete only run computers the caller confirms are terminal. */
	recoverTerminal?: (info: ComputerInfo) => boolean | Promise<boolean>;
	signal?: AbortSignal;
}

export interface Swept {
	/** Refused deletes and the earliest due time in milliseconds since epoch. Absent on a clean sweep. */
	overdue?: { computers: number; oldest: number };
	/** The names of the computers deleted. */
	deleted: string[];
	/** How many of the listed computers the sweep left. */
	kept: number;
	/** For a provider with sweepLeftovers: what its computers left behind that the sweep removed, by name. */
	leftovers?: string[];
}

/** Clock skew a deadline may carry past now + maxLifetimeMs before it counts as unreadable. */
const SKEW_MS = 60_000;

/** Whether a run's computer's deadline is ahead of at, and readable: no later than at + cap. */
const alive = (deadline: Date | undefined, at: number, cap: number): boolean => {
	const time = deadline instanceof Date ? deadline.getTime() : Number.NaN;
	return !Number.isNaN(time) && time > at && time <= at + cap;
};

/**
 * Whose a listed computer is. A provider that declares no persistence keeps no agent's computer, so all of its are runs',
 * whatever their labels say: an owner label a caller put on a run's spec never keeps it from the janitor. Of a provider
 * that declares persistence, an agent's: its owner label says so (an owner label that cannot be read too, with no owner
 * known), or the provider marks it owned (its info's owned, with owner when the listing knows it). A run's otherwise.
 */
function tenureOf(info: Pick<ComputerInfo, "labels" | "owned" | "owner">, persistence: ComputerCapabilities["persistence"]): { agent: false } | { agent: true; owner?: ComputerOwner } {
	if (persistence === undefined) return { agent: false };
	const label = ownerOf(info.labels);
	if (!label.ok) return { agent: true };
	if (label.value !== undefined) return { agent: true, owner: label.value };
	if (info.owned === true) return { agent: true, ...(info.owner === undefined ? {} : { owner: info.owner }) };
	return { agent: false };
}

/** Whether an agent's computer ends: its owner is gone, or it has been detached for longer than its idle TTL. */
async function ownerEnds(info: ComputerInfo, owner: ComputerOwner, at: number, ownerGone: SweepOptions["ownerGone"]): Promise<boolean> {
	if (ownerGone !== undefined && (await ownerGone(owner)) === true) return true;
	const since = info.detachedAt instanceof Date ? info.detachedAt.getTime() : Number.NaN;
	return owner.idleTtlMs !== undefined && !Number.isNaN(since) && at - since >= owner.idleTtlMs;
}

/**
 * Deletes every computer the provider lists whose deadline has passed, or whose deadline is missing or unreadable
 * (fail closed); leaves the rest. A deadline more than the provider's maxLifetimeMs past now (with a minute for clock
 * skew) counts as unreadable: no computer the provider made can carry one. Only for a provider that declares lifetime
 * "janitor"; a caller runs it on a schedule. A computer that cannot be deleted does not stop the sweep: the result is
 * then an error naming it and what was deleted. A provider with sweepLeftovers then removes, with the same labels and
 * time, what its computers left behind (Docker: egress proxies and volumes whose computer is gone).
 *
 * An agent's computer (an owner label, or an info the provider marks owned, of a provider that declares persistence: of
 * one that does not, an owner label is a caller's and keeps nothing) is never deleted by a deadline: only when
 * its owner is gone (ownerGone), or once it has been detached for longer than its owner's idle TTL. One whose owner
 * the janitor cannot read is kept. A
 * provider that declares persistence is swept for its agents' computers alone under lifetime "vendor", since no vendor
 * ends them. A caller that opts into recoverTerminal instead sweeps only run computers it confirms are terminal,
 * regardless of deadline, and does not sweep leftovers.
 */
export async function sweep(provider: ComputerProvider, { labels = {}, now, runEnded, firstRefused, ownerGone, mine, recoverTerminal, signal }: SweepOptions = {}): Promise<Result<Swept, ComputerError & Pick<Swept, "overdue">>> {
	const { lifetime, maxLifetimeMs, persistence } = provider.capabilities();
	const recover = lifetime === "vendor" ? recoverTerminal : undefined;
	if (lifetime !== "janitor" && persistence === undefined && recover === undefined) {
		return fail("refused", `the ${provider.id} provider declares lifetime "${lifetime}": its vendor ends its computers itself, so the janitor does not sweep them`);
	}
	if (now !== undefined && !(now instanceof Date && !Number.isNaN(now.getTime()))) return fail("invalid", "now must be a Date");
	const at = (now ?? new Date()).getTime();
	// A provider that declares no cap has no over-cap line: the janitor never deletes on a rule it cannot read.
	const cap = Number.isSafeInteger(maxLifetimeMs) && maxLifetimeMs > 0 ? maxLifetimeMs + SKEW_MS : Number.POSITIVE_INFINITY;
	if (signal?.aborted) return fail("aborted", "the sweep was aborted before it began");
	const listed = await provider.list(labels, { signal });
	if (!listed.ok) return listed;
	const deleted: string[] = [];
	const failed: string[] = [];
	const refused = new Map<string, number>();
	let oldest = Number.POSITIVE_INFINITY;
	let firstError: ComputerError | undefined;
	let kept = 0;
	for (const info of listed.value) {
		const { ref, deadline } = info;
		const tenure = tenureOf(info, persistence);
		// An agent's computer goes by its owner's rules, never a deadline: one whose owner the janitor cannot read is kept.
		// A run's goes by its deadline, and under lifetime "vendor" its vendor ends it.
		const ends = recover ? !tenure.agent && (await recover(info)) === true
			: tenure.agent ? tenure.owner !== undefined && (await ownerEnds(info, tenure.owner, at, ownerGone))
			: lifetime === "janitor" && (runEnded?.(info) || !alive(deadline, at, cap));
		if (!ends) {
			kept++;
			continue;
		}
		if (signal?.aborted) return fail("aborted", `the sweep was aborted; it had deleted ${deleted.join(", ") || "none"}`);
		const released = await provider.release(ref, "delete", recover ? { signal } : undefined);
		if (released.ok) deleted.push(ref.name);
		else {
			firstError ??= released.error;
			failed.push(`${ref.name}: ${released.error.message}`);
			const since = firstRefused?.get(ref.name) ?? at;
			refused.set(ref.name, since);
			const time = deadline instanceof Date ? deadline.getTime() : Number.NaN;
			oldest = Math.min(oldest, time <= at ? time : since);
		}
	}
	// Then what the computers left behind (a provider's own parts whose computer is gone), after the computers, since a
	// computer released above takes its own parts with it.
	let leftovers: string[] | undefined;
	let leftBehind: string | undefined;
	if (provider.sweepLeftovers && !recover) {
		if (signal?.aborted) return fail("aborted", `the sweep was aborted; it had deleted ${deleted.join(", ") || "none"}`);
		const left = await provider.sweepLeftovers({ labels, now: new Date(at), signal, ...(mine === undefined ? {} : { mine }) });
		if (left.ok) leftovers = left.value;
		else {
			firstError ??= left.error;
			leftBehind = left.error.message;
		}
	}
	// A failed listing or a cut sweep tells us nothing about missing computers.
	if (firstRefused && !signal?.aborted) {
		firstRefused.clear();
		for (const [name, since] of refused) firstRefused.set(name, since);
	}
	if (firstError) {
		const words = [...(failed.length > 0 ? [`could not delete ${failed.join("; ")}`] : []), ...(leftBehind === undefined ? [] : [`could not remove what its computers left behind: ${leftBehind}`])];
		const result = failAs(firstError, `the sweep deleted ${deleted.join(", ") || "none"} but ${words.join(", and ")}`);
		if (result.ok || !refused.size) return result;
		return { ok: false, error: { ...result.error, overdue: { computers: refused.size, oldest } } };
	}
	return ok({ deleted, kept, ...(leftovers === undefined ? {} : { leftovers }) });
}

export interface ReleaseOlderOptions extends Pick<ReleaseContext, "signal" | "withoutSave" | "onUnsaved" | "onSaved"> {
	serverId?: string | undefined;
	/** More labels every computer it releases carries, beside the run's (serve: its server's and its run's start,
	 *  RUN_SERVER_LABEL and RUN_START_LABEL). */
	labels?: Record<string, string>;
	/** A run's own computer that is still being paused is left for the janitor and named in `parking`, not failed: nothing
	 *  resumes it, and the new claim need not wait to delete it. */
	leaveParking?: boolean;
	/** A computer still starting whose delete is refused is left, and named (ReleasedOlder.starting), rather than failing the call. */
	leaveStarting?: boolean;
}

/** The labels a listing of `run`'s computers asks: the run's first (a vendor that filters by one label lists by it,
 *  Browserbase's first queryable one), then `also`'s, never another run's. */
function runFilter(run: string, also: Record<string, string>): Record<string, string> {
	const filter: Record<string, string> = { [RUN_LABEL]: run, ...also };
	filter[RUN_LABEL] = run;
	return filter;
}

export interface ReleasedOlder {
	/** With leaveParking: the computers left because they are still being paused. */
	parking?: ComputerRef[];
	/** With leaveStarting: the computers still starting whose delete was refused, for the caller to ask again. */
	starting?: ComputerRef[];
	/** The run's computers deleted: each with a lower epoch, and each that carries no epoch it can read. */
	released: ComputerRef[];
	/** The agents' computers among them, detached instead of deleted: their state kept for the claim to attach. */
	detached: ComputerRef[];
	/** The run's computers of this very epoch, left as they are. */
	kept: ComputerRef[];
	/** Of those released, each whose epoch label was missing or not an epoch, with what was wrong: it could not prove it is current. */
	unproven: Array<{ ref: ComputerRef; problem: string }>;
	/** For a provider with sweepLeftovers: the parts the run's claims below the epoch left with no computer, removed, by name. */
	leftovers: string[];
}

/** Whether a run's computer is `serverId`'s to release: only one labelled with it. One with no server label names no
 *  server, so it is no server's: only a caller with no id of its own takes it. */
export function runServerMatches(labels: Record<string, string> | undefined, serverId: string | undefined): boolean {
	return labels?.[RUN_SERVER_LABEL] === serverId;
}

/**
 * A takeover's first step, for a new claim of run at epoch: deletes every computer of the run labelled with a lower
 * epoch, and every one of the run whose epoch label is missing or unreadable, since it cannot prove it is current. The
 * run's computers of this epoch are kept. A computer of the run with a higher epoch means a later claim holds the run:
 * the call is refused as fenced before it releases anything. It lists by the run's label, and still holds each listed
 * computer to it: a computer of another run is never touched, whatever list gives. With `labels`, it lists by those too
 * and holds each listed computer to every one of them, so a computer that lacks one (serve: another server's run of the
 * same id, by its agentrun.run.server, or an earlier run of the id on this server, by its agentrun.run.start) is never
 * touched, released or counted as a later claim's.
 *
 * A provider with sweepLeftovers then removes, after the releases, what the run's claims below the epoch left with no
 * computer (Docker: the egress proxy and volume of a create cut off before its computer ran), whatever their age: those
 * claims are over, so none of their creates is under way (claimsBelow). The sweep lists by the run label and checks
 * the server marker on each part. A part whose computer is still there is kept.
 *
 * Every release, and that sweep, is attempted. When any fails, the result is an error naming each computer left and why,
 * and what was released: a partial cleanup is never a success, so a caller revokes nothing and mounts nothing after it. An aborted
 * call starts no further release and says which ran. It revokes no mount: that is the root helper's, inside the
 * computer, and a deleted computer holds none.
 *
 * An agent's computer (an owner label, readable or not, or an info marked owned, of a provider that declares
 * persistence) of a lower epoch is detached, never deleted: its state is the agent's, and the new claim attaches it.
 */
export async function releaseOlder(provider: ComputerProvider, run: string, epoch: number, { signal, serverId, labels: also = {}, leaveParking, leaveStarting, ...release }: ReleaseOlderOptions = {}): Promise<Result<ReleasedOlder>> {
	const problem = runProblem(run) ?? epochProblem(epoch);
	if (problem !== undefined) return fail("invalid", problem);
	const what = `the release of run ${JSON.stringify(run)}'s computers below epoch ${epoch}`;
	if (signal?.aborted) return fail("aborted", `${what} was aborted before it began`);
	const filter = runFilter(run, also);
	const matchesScope = (labels: Record<string, string>) =>
		runServerMatches(labels, also[RUN_SERVER_LABEL] ?? serverId) &&
		Object.entries(also).every(([key, value]) => labels[key] === value);
	// One a lost claim's create left starting is the run's too, though it never ran.
	const listed = await provider.list(filter, { signal, starting: true });
	if (!listed.ok) return failAs(listed.error, `could not list run ${JSON.stringify(run)}'s computers: ${listed.error.message}`);

	const { persistence } = provider.capabilities();
	const older: Array<{ ref: ComputerRef; epoch?: number; owned: boolean; starting: boolean }> = [];
	const kept: ComputerRef[] = [];
	const unproven: ReleasedOlder["unproven"] = [];
	const newer: string[] = [];
	for (const info of listed.value) {
		const { ref, labels } = info;
		if (labels?.[RUN_LABEL] !== run || !matchesScope(labels)) continue;
		// One with a role of its own beside the run's computer holds no folder of the run's: whoever made it lets it go.
		if (labels[RUN_ROLE_LABEL] !== undefined) continue;
		const read = epochOf(labels);
		const owned = tenureOf(info, persistence).agent;
		const starting = info.state === "starting";
		// An agent's own computer coming up is its next claim's to attach.
		if (owned && starting) continue;
		if (!read.ok) {
			older.push({ ref, owned, starting });
			unproven.push({ ref, problem: read.error.message });
		} else if (read.value < epoch) older.push({ ref, epoch: read.value, owned, starting });
		else if (read.value === epoch) kept.push(ref);
		else newer.push(`${ref.name} at epoch ${read.value}`);
	}
	if (newer.length > 0) {
		return fail("refused", `fenced: run ${JSON.stringify(run)} has ${newer.join(", ")}, above this claim's epoch ${epoch}; a later claim holds the run, so nothing was released`);
	}

	const released: ComputerRef[] = [];
	const detached: ComputerRef[] = [];
	const failed: string[] = [];
	const undeleted: Undeleted[] = [];
	let firstError: ComputerError | undefined;
	let leftovers: string[] = [];
	let leftBehind: string | undefined;
	const parking: ComputerRef[] = [];
	const leftStarting: ComputerRef[] = [];
	const done = () =>
		`it released ${released.map((ref) => ref.name).join(", ") || "none"}${detached.length > 0 ? `, detached the agents' ${detached.map((ref) => ref.name).join(", ")}` : ""}${failed.length > 0 ? `, and could not release ${failed.join("; ")}` : ""}${leftBehind === undefined ? "" : `, and could not remove what its claims left behind: ${leftBehind}`}`;
	for (const [at, { ref, epoch: was, owned, starting }] of older.entries()) {
		if (signal?.aborted) {
			const left = older.slice(at).map((one) => one.ref.name);
			return fail("aborted", `${what} was aborted: ${done()}; it did not start ${left.join(", ")}`);
		}
		const result = await provider.release(ref, owned ? "detach" : "delete", release);
		if (result.ok) (owned ? detached : released).push(ref);
		else if (leaveParking && !owned && result.error.parking) parking.push(ref);
		else if (leaveStarting && starting && !result.error.left) leftStarting.push(ref);
		else {
			firstError ??= result.error;
			if (!owned) undeleted.push({ ref, code: result.error.code, ...(result.error.left ? { left: true as const } : {}) });
			failed.push(`${ref.name} (${was === undefined ? "no epoch" : `epoch ${was}`}): ${result.error.message}`);
		}
	}
	// Then what the run's ended claims left with no computer, after their computers, which take their own parts with them.
	if (provider.sweepLeftovers) {
		if (signal?.aborted) return fail("aborted", `${what} was aborted: ${done()}; it did not start the sweep of what its claims left behind`);
		const left = await provider.sweepLeftovers({ labels: filter, now: new Date(), claimsBelow: epoch, mine: matchesScope, ...(signal ? { signal } : {}) });
		if (left.ok) leftovers = left.value;
		else {
			firstError ??= left.error;
			leftBehind = left.error.message;
		}
	}
	if (firstError) {
		const incomplete = failAs(firstError, `${what} is incomplete: ${done()}`);
		return incomplete.ok || undeleted.length === 0 ? incomplete : { ok: false, error: { ...incomplete.error, undeleted } };
	}
	return ok({ released, detached, kept, unproven, leftovers, ...(parking.length > 0 ? { parking } : {}), ...(leftStarting.length > 0 ? { starting: leftStarting } : {}) });
}

/** What a host records around each release releaseUnheld makes. `releasing` runs before a computer's release is sent: a
 *  host saves what it will book the computer's time by (its id, and when its vendor made it), so a process that ends
 *  between the release and its booking leaves a record a later one books from. One that throws holds that computer back:
 *  it is not released, and is named in `failed`. `released` runs once a computer's release answered, before the next
 *  release is sent: a host books that one's time there, so a later release that does not answer leaves it booked. One
 *  that throws ends the sweep with its error. */
export interface UnheldHooks {
	releasing?: (computer: { ref: ComputerRef; labels: Record<string, string>; createdAt?: Date }) => Promise<void>;
	released?: (computer: { ref: ComputerRef; labels: Record<string, string>; createdAt?: Date }) => Promise<void>;
}

export interface ReleasedUnheld {
	/** The run's computers of this epoch that nothing held, released: each with its labels and, where its listing says,
	 *  when its vendor made it (the time a host books for it). */
	released: Array<{ ref: ComputerRef; labels: Record<string, string>; createdAt?: Date }>;
	/** The run's computers of this epoch that `held` kept, left as they are. */
	held: ComputerRef[];
	/** Each release that failed, with its words: the computer is left to its lifetime, and its labels let a sweep find it. */
	failed: Array<{ ref: ComputerRef; problem: string }>;
}

/**
 * When a claim lets its run go: deletes every computer of the run labelled with this claim's epoch that `held` does not
 * keep. A create whose reply was lost can leave a computer that no claim holds (one that another create's converge did
 * not answer, which its own recovery kept), and a vendor that ends its computers itself (lifetime "vendor") runs it to
 * its lifetime otherwise: the janitor's sweep refuses such a provider, and releaseOlder takes only lower epochs.
 *
 * It lists by the run's label and holds each listed computer to it, as releaseOlder does: a computer of another run is
 * never touched, whatever list gives. With `labels`, it lists by those too and holds each listed computer to every one
 * of them, so a computer that lacks one (serve: another server's run of the same id, by its agentrun.run.server, or an
 * earlier run of the id on this server, by its agentrun.run.start) is never released. A computer of another epoch is left (a lower one is the next claim's releaseOlder,
 * a higher one a later claim's own), and so is one whose epoch cannot be read, and an agent's computer (an owner label,
 * or an info marked owned, of a provider that declares persistence), which is never a run's to end. `held` is asked of
 * each computer of the run and epoch once the list has answered, so a host reads what it holds after the list: what it
 * made before then is in its own record.
 *
 * Every release is attempted, and each that fails is named in the result, never an error: the ones released are
 * released whatever the others did, so a host books each. A list that fails is the error. An aborted call starts no
 * further release; the result names what it released.
 */
export async function releaseUnheld(provider: ComputerProvider, run: string, epoch: number, held: (info: ComputerInfo) => boolean | Promise<boolean>, { signal, releasing, released: told, labels: also = {} }: CallContext & UnheldHooks & Pick<ReleaseOlderOptions, "labels"> = {}): Promise<Result<ReleasedUnheld>> {
	const problem = runProblem(run) ?? epochProblem(epoch);
	if (problem !== undefined) return fail("invalid", problem);
	if (signal?.aborted) return fail("aborted", `the release of run ${JSON.stringify(run)}'s unheld computers was aborted before it began`);
	const listed = await provider.list(runFilter(run, also), { signal });
	if (!listed.ok) return failAs(listed.error, `could not list run ${JSON.stringify(run)}'s computers: ${listed.error.message}`);
	const { persistence } = provider.capabilities();
	const result: ReleasedUnheld = { released: [], held: [], failed: [] };
	for (const info of listed.value) {
		const { ref, labels } = info;
		if (labels?.[RUN_LABEL] !== run || Object.entries(also).some(([key, value]) => labels[key] !== value)) continue;
		const read = epochOf(labels);
		if (!read.ok || read.value !== epoch || tenureOf(info, persistence).agent) continue;
		if (await held(info)) {
			result.held.push(ref);
			continue;
		}
		if (signal?.aborted) break;
		const computer = { ref, labels, ...(info.createdAt instanceof Date ? { createdAt: info.createdAt } : {}) };
		try {
			await releasing?.(computer);
		} catch (error) {
			result.failed.push({ ref, problem: `its release was not sent, as what books its time could not be saved first: ${error instanceof Error ? error.message : String(error)}` });
			continue;
		}
		const released = await provider.release(ref, "delete");
		if (!released.ok) {
			result.failed.push({ ref, problem: released.error.message });
			continue;
		}
		result.released.push(computer);
		await told?.(computer);
	}
	return ok(result);
}
