// The run and its claim epoch, as two labels every computer of a run carries. The claim epoch is the one fence for runs
// and computers: a new claim is epoch + 1, and it releases every computer of the run labelled with a lower epoch
// (releaseOlder, in janitor.ts). Both names live here alone, with the run label's hash: a provider whose computers keep
// only that (Orgo's names) lists it under RUN_HASH_LABEL, so a caller can still tell whose run a computer is.
//
// A run id is a caller's, unique only within one server's store, so a computer of a server's run carries that server's
// id too (agentrun.run.server): two servers on one vendor account can each have a run of the same id, and neither ever
// takes, attaches or deletes the other's computer by it (serve lists and releases by the run and its server together).
// Within one server a run id can be freed (its run removed) and made again, so the computer carries its run's start as
// well (agentrun.run.start): a computer of the run's earlier start is another run's leftover, never a claim of this one,
// so its epoch neither fences nor is released by this run's claims (serve lists by the run, its server and its start).
//
// An agent's persistent computer carries its owner as more labels, set at create: agentrun.owner=agent:<id>, the
// agent's server when the owner names one, and the owner's idle TTL when it set one. The run and epoch labels then name
// the claim that holds it now.
import { createHash } from "node:crypto";
import { epochProblem } from "./mount.js";
import { type ComputerOwner, ownerProblem, requestIdProblem } from "./provider.js";
import { fail, ok, type Result } from "./result.js";

export { epochProblem };

/** The run a computer works for. */
export const RUN_LABEL = "agentrun.run";
/** The server that made this run's computer. */
export const RUN_SERVER_LABEL = "agentrun.run.server";

/** A create's request scoped to its server in a shared vendor account. */
export function serverRequestId(requestId: string, server: string | undefined): string {
	if (typeof server !== "string" || requestIdProblem(requestId) !== undefined) return requestId;
	return createHash("sha256").update(RUN_SERVER_LABEL).update("\0").update(server).update("\0").update(requestId).digest("hex");
}
/** The claim epoch of the run's runner that made the computer, in decimal. */
export const EPOCH_LABEL = "agentrun.epoch";
/** When the run the computer works for was made, by its server (serve: the run row's started_at), in whole milliseconds,
 *  in decimal, beside RUN_LABEL and RUN_SERVER_LABEL: a run id freed and made again is a run of another start. Letters,
 *  digits and dots alone, so every provider's label keys take it (Browserbase's take no other). */
export const RUN_START_LABEL = "agentrun.run.start";
/** What a run's computer is for, where it is not the run's own: a second computer beside it ("offload"). None on the
 *  run's own, so whoever lists a run's computers by its labels can tell the two apart. */
export const RUN_ROLE_LABEL = "agentrun.run.role";
/** The run label's hash (runHashOf: with the server and start labels, where the computer carries them), listed in place
 *  of RUN_LABEL by a provider that keeps only the hash and is listed with no run label to match. */
export const RUN_HASH_LABEL = "agentrun.run.hash";

/**
 * The hash a provider that keeps only a hash (Orgo's names) keeps of a run's computer: of its run, and of its server's
 * before it after a NUL (which none may hold) when it carries one (RUN_SERVER_LABEL), and of its run's start between them
 * after another when it carries that too (RUN_START_LABEL): one run id on two servers, or made twice on one, has a hash
 * for each, and a computer of one is never listed under another's. A start with no server is no part of it.
 */
export function runHashOf(run: string, server?: string, start?: string): string {
	return runHash(server === undefined ? run : start === undefined ? `${server}\0${run}` : `${server}\0${start}\0${run}`);
}

/** The run label's hash, as a provider keeps it where the run itself doesn't fit (a computer's name): base32 of its
 *  sha256, lower case, 16 letters. */
export function runHash(run: string): string {
	const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
	const bytes = createHash("sha256").update(run, "utf8").digest();
	let bits = 0;
	let value = 0;
	let out = "";
	for (const byte of bytes) {
		value = (value << 8) | byte;
		bits += 8;
		while (bits >= 5 && out.length < 16) {
			out += alphabet[(value >>> (bits - 5)) & 31];
			bits -= 5;
		}
		if (out.length >= 16) break;
	}
	return out;
}

/** The agent a persistent computer belongs to, as agent:<id>. */
export const OWNER_LABEL = "agentrun.owner";
/** The server that agent is on, when the owner names one (owner.server). */
export const OWNER_SERVER_LABEL = "agentrun.owner-server";
/** The owner's idle TTL of a persistent computer, in milliseconds, in decimal: how long it may stay detached. */
export const IDLE_TTL_LABEL = "agentrun.idle-ttl-ms";

/** A whole number as a label holds it: decimal digits, no sign, no leading zero, no space. */
const DECIMAL = /^(?:0|[1-9][0-9]*)$/;

/**
 * The labels of an agent's computer: its owner, its server when the owner names one, and its idle TTL when the owner
 * set one. Throws, in words, on an owner that is not one.
 */
export function ownerLabels(owner: ComputerOwner): Record<string, string> {
	const problem = ownerProblem(owner);
	if (problem !== undefined) throw new TypeError(problem);
	return {
		[OWNER_LABEL]: `agent:${owner.agent}`,
		...(owner.server === undefined ? {} : { [OWNER_SERVER_LABEL]: owner.server }),
		...(owner.idleTtlMs === undefined ? {} : { [IDLE_TTL_LABEL]: String(owner.idleTtlMs) }),
	};
}

/** The labels an owner's listing filters by: its agent's, and its server's when it names one (no idle TTL). */
export function ownerFilter(owner: Pick<ComputerOwner, "agent" | "server">): Record<string, string> {
	const { [IDLE_TTL_LABEL]: _, ...labels } = ownerLabels({ agent: owner.agent, ...(owner.server === undefined ? {} : { server: owner.server }) });
	return labels;
}

/**
 * A computer's owner, read from its labels: undefined for a run's computer (no owner label). An owner label that is not
 * agent:<id>, a server label that is not a server id, or an idle TTL that is not a decimal whole number above 0, is
 * invalid, in words naming what it reads.
 */
export function ownerOf(labels: Record<string, string> | undefined): Result<ComputerOwner | undefined> {
	if (typeof labels !== "object" || labels === null || Array.isArray(labels)) return fail("invalid", "the computer's labels are not a map of names to strings");
	if (!Object.hasOwn(labels, OWNER_LABEL)) return ok(undefined);
	const text: unknown = labels[OWNER_LABEL];
	const agent = typeof text === "string" && text.startsWith("agent:") ? text.slice("agent:".length) : undefined;
	if (agent === undefined || ownerProblem({ agent }) !== undefined) return fail("invalid", `the label ${OWNER_LABEL} reads ${JSON.stringify(text)}, not agent:<id>`);
	let owner: ComputerOwner = { agent };
	if (Object.hasOwn(labels, OWNER_SERVER_LABEL)) {
		const server: unknown = labels[OWNER_SERVER_LABEL];
		if (typeof server !== "string" || ownerProblem({ agent, server }) !== undefined) return fail("invalid", `the label ${OWNER_SERVER_LABEL} reads ${JSON.stringify(server)}, not a server's id`);
		owner = { agent, server };
	}
	if (!Object.hasOwn(labels, IDLE_TTL_LABEL)) return ok(owner);
	const ttl: unknown = labels[IDLE_TTL_LABEL];
	const idleTtlMs = typeof ttl === "string" && DECIMAL.test(ttl) ? Number(ttl) : Number.NaN;
	if (!(Number.isSafeInteger(idleTtlMs) && idleTtlMs > 0)) return fail("invalid", `the label ${IDLE_TTL_LABEL} reads ${JSON.stringify(ttl)}, not a whole number of milliseconds above 0`);
	return ok({ ...owner, idleTtlMs });
}

/** An epoch as a label holds it: decimal digits, no sign, no leading zero, no space. */
const EPOCH_TEXT = DECIMAL;

/**
 * Why run is not a run id, in words, or undefined when it is one: a non-empty string with no NUL byte. That is the
 * strictest rule the providers share for a label's value (Docker, Daytona and Modal each refuse only a NUL), so every
 * provider takes it.
 */
export function runProblem(run: unknown): string | undefined {
	if (typeof run !== "string" || run === "") return "a run id must be a non-empty string";
	if (run.includes("\0")) return "a run id cannot hold a NUL byte: no provider takes one in a label";
	return undefined;
}

/** Why start is not a run's start, in words, or undefined when it is one: a whole number of milliseconds, 0 or more. */
function startProblem(start: unknown): string | undefined {
	return typeof start === "number" && Number.isSafeInteger(start) && start >= 0 ? undefined : `a run's start must be a whole number of milliseconds, 0 or more, not ${JSON.stringify(start)}`;
}

/**
 * The labels of a computer of this run, made under this claim epoch: { "agentrun.run": run, "agentrun.epoch": "<epoch>" },
 * with a server { "agentrun.run.server": server }, whose run it is, and with its start too { "agentrun.run.start":
 * "<start>" }, when the run was made (serve gives every computer of its runs both). A run, an epoch, a server or a start
 * that is not one (a server id is held to a run id's rule), or a start with no server, is a caller's mistake, so it
 * throws, in words.
 */
export function runLabels(run: string, epoch: number, server?: string, start?: number): Record<string, string> {
	const problem =
		runProblem(run) ??
		epochProblem(epoch) ??
		(server === undefined || runProblem(server) === undefined ? undefined : "a server id must be a non-empty string with no NUL byte") ??
		(start === undefined ? undefined : server === undefined ? "a run's start is its server's record of it: give the server too" : startProblem(start));
	if (problem !== undefined) throw new TypeError(problem);
	return { [RUN_LABEL]: run, [EPOCH_LABEL]: String(epoch), ...(server === undefined ? {} : { [RUN_SERVER_LABEL]: server }), ...(start === undefined ? {} : { [RUN_START_LABEL]: String(start) }) };
}

/**
 * A computer's claim epoch, read from its labels. A missing label is not_found; a value other than a decimal whole number
 * with no sign, leading zero or space, up to 2^53 - 1, is not an epoch: invalid, in words naming what it reads.
 */
export function epochOf(labels: Record<string, string> | undefined): Result<number> {
	if (typeof labels !== "object" || labels === null || Array.isArray(labels)) return fail("invalid", "the computer's labels are not a map of names to strings");
	if (!Object.hasOwn(labels, EPOCH_LABEL)) return fail("not_found", `the computer carries no ${EPOCH_LABEL} label`);
	const text: unknown = labels[EPOCH_LABEL];
	const epoch = typeof text === "string" && EPOCH_TEXT.test(text) ? Number(text) : Number.NaN;
	if (!Number.isSafeInteger(epoch)) {
		return fail("invalid", `the label ${EPOCH_LABEL} reads ${JSON.stringify(text)}, not an epoch: a decimal whole number with no sign, leading zero or space`);
	}
	return ok(epoch);
}
