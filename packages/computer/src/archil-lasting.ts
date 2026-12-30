// Archil's lasting machines (./lasting.ts): the sandboxes that outlive a run, each a fork of a stopped
// template. They are apart from the runs' own (./archil.ts): another name, labels that are not packed, and no call here
// repeats another's. Sources as ./archil-sdk.ts names them, and Archil's API reference (docs.archil.com).
//
// What Archil does, and what follows from it:
// - The SDK repeats a start, a stop, a pause, a resume, a delete, a new rule and a new limit up to three times after a
//   lost answer or a server error, and takes no option against it (S retryApiRequest). So an UnclearAnswer's `ended`
//   settles only once the SDK is done with the call.
// - The SDK's own wait for a state has no bound (S waitWhileSandboxStatus). So each call is sent with wait false, and the
//   state is read here.
// - A fork of a running sandbox pauses it and copies its memory. So a template is read first, and must be stopped.
// - A sandbox handle keeps one connection for its commands, which a pause ends for good. So each call takes a new handle,
//   and the host lets go of its own after a wake.
// - Any request with a good port token wakes a paused sandbox, and any new command does too.
// - A failed sandbox keeps its disk as of the last flush, and a start boots it from there (Archil's docs, "What survives a
//   crash"). A start that was taken is answered "pending" or "running", and the SDK's own wait takes the first other state
//   for its end (S waitForSandboxStart). A read here is a call of its own, and one that still says "failed" may be from
//   before the start. So it counts only once it can't be (#change).
import { type SdkClient, type SdkNetwork, type SdkSandbox, codeOf, statusOf } from "./archil-sdk.js";
import { type HostCall, HostError } from "./host.js";
import { dateOf, isWhole } from "./hosted/values.js";
import { type ForkRequest, isMine, type LastingMachine, type LastingMachines, type LastingState, type Mine, UnclearAnswer } from "./lasting.js";
import type { PortOpen } from "./provider.js";
import { waitUntil } from "./wait.js";

/** Archil's states (T SandboxStatus) as a lasting machine's; "deleted" is no machine at all. */
const STATES: Readonly<Record<string, LastingState>> = {
	pending: "starting",
	running: "running",
	pausing: "pausing",
	paused: "paused",
	stopping: "stopping",
	stopped: "stopped",
	exited: "failed",
	failed: "failed",
	deleting: "deleting",
};
/** A session's longest limit and its shortest (Archil's API reference, Set Sandbox Timeouts). */
const MAX_LIMIT_S = 36 * 3600;
const MIN_LIMIT_S = 60;
/** A port token's longest life ("8760h"). */
const MAX_TOKEN_S = 365 * 24 * 3600;
/** The header Archil reads a port token from. */
const TOKEN_HEADER = "X-Archil-Token";
/** How long a machine is looked for after an answer that was lost: Archil may still be making the change. */
const LOOKUP_MS = 30_000;
const NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** Archil's own labels: a key and a value of 1 to 63 letters, digits and ._- each. */
const LABEL = /^[A-Za-z0-9._-]{1,63}$/;
const HOSTNAME = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i;

const wordsOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replaceAll(/\s+/g, " ").slice(0, 300);
/** Whether Archil may have done the call all the same: no answer, a timeout on the way, or a server error. */
const unclear = (error: unknown): boolean => {
	const status = statusOf(error);
	return status === undefined || status === 408 || status >= 500;
};
const some = (value: unknown): boolean => Array.isArray(value) && value.length > 0;

/**
 * Whether a rule denies everything: deny by default and nothing allowed over it. A field this file does not know could
 * open something, so a rule that has one is not taken for "deny".
 */
export function deniesAll(network: SdkNetwork | undefined): boolean {
	const { egress, ...others } = network ?? {};
	if (egress === undefined || egress === null || typeof egress !== "object") return false;
	const { default: fallback, allow, deny: _deny, drain_on_pause: _drain, ...unknown } = egress;
	const empty = (value: unknown) => value === undefined || value === null;
	return fallback === "deny" && (empty(allow) || (Array.isArray(allow) && allow.length === 0)) && [...Object.values(others), ...Object.values(unknown)].every(empty);
}

/** What the host of the runs' sandboxes gives this one, and what a test sets. */
export interface ArchilLastingOptions {
	/** Told of a sandbox whose earlier handles are no good now: its session ended, or a new one began. */
	renewed?: (id: string) => void;
	/** The first pause between two reads of a state, ms. */
	pollMs?: number;
}

export class ArchilLasting implements LastingMachines {
	readonly maxLimitMs = MAX_LIMIT_S * 1000;
	readonly #client: SdkClient;
	readonly #renewed: (id: string) => void;
	readonly #pollMs: number;

	constructor(client: SdkClient, { renewed = () => {}, pollMs = 250 }: ArchilLastingOptions = {}) {
		this.#client = client;
		this.#renewed = renewed;
		this.#pollMs = pollMs;
	}

	async read(id: string, ctx: HostCall): Promise<LastingMachine | undefined> {
		const sandbox = await this.#get(id, ctx);
		return sandbox === undefined ? undefined : machineOf(sandbox);
	}

	async list(mine: Mine, ctx: HostCall): Promise<LastingMachine[]> {
		// The name alone is asked of Archil, and both are held here: a listing that filters by less gives no more.
		const listed = await this.#ask("the listing", () => this.#client.sandboxes.list({ namePrefix: mine.namePrefix }), ctx);
		return listed.map(machineOf).filter((machine): machine is LastingMachine => machine !== undefined && isMine(machine, mine));
	}

	async fork(template: string, request: ForkRequest, ctx: HostCall): Promise<LastingMachine> {
		const { name, labels, limitMs } = request;
		if (!NAME.test(name)) throw new HostError("invalid", `a fork's name is 1 to 63 lowercase letters, digits and dashes, not ${JSON.stringify(name)}`);
		if (Object.keys(labels).length === 0) throw new HostError("invalid", "a fork needs a label of its caller's: without one it keeps its template's, and no listing finds it");
		for (const [key, value] of Object.entries(labels)) if (!LABEL.test(key) || !LABEL.test(value)) throw new HostError("invalid", `Archil takes a label of 1 to 63 letters, digits and ._- on both sides, not ${JSON.stringify(`${key}=${value}`)}`);
		const seconds = limitSeconds(limitMs);
		const mine: Mine = { namePrefix: name, labels };
		const named = async (): Promise<SdkSandbox | undefined> => (await this.#ask("the look by name", () => this.#client.sandboxes.list({ namePrefix: name }), ctx)).find((sandbox) => sandbox.name === name && machineOf(sandbox) !== undefined);
		const own = (found: SdkSandbox | undefined): SdkSandbox | undefined => {
			if (found !== undefined && !isMine({ name, labels: found.labels ?? {} }, mine)) throw new HostError("exists", `the name ${name} is another machine's: it does not carry this request's labels`);
			return found;
		};
		// An earlier call of the same request may have made it.
		const made = own(await named()) ?? own(await this.#forkOnce(await this.#template(template, ctx), { name, labels }, named, ctx))!;
		// At once, so a caller that dies here leaves no fork with its template's limit alone. Archil refuses a new limit while
		// the fork starts, so the caller sets it again once it runs, and there a refusal counts. One the SDK is still at could
		// land over that later limit, so it is unclear, and the same request finds the fork by its name.
		await this.#send(`the limit of the fork ${name}`, () => made.setTimeout({ timeoutSeconds: seconds, idleTtlSeconds: 0 }), ctx).catch((error: unknown) => {
			if (error instanceof UnclearAnswer) throw error;
		});
		return machineOf(made) ?? { id: made.id, name, labels, state: "deleting" };
	}

	async start(id: string, ctx: HostCall): Promise<void> {
		await this.#change(id, { what: "the start", from: ["stopped", "failed"], by: ["starting"], to: "running", send: (sandbox) => sandbox.start({ wait: false }) }, ctx);
	}

	async stop(id: string, ctx: HostCall): Promise<void> {
		if ((await this.#settledPause(id, ctx))?.state === "failed") return;
		await this.#change(id, { what: "the stop", from: ["starting", "running", "paused", "unknown"], by: ["stopping"], to: "stopped", send: (sandbox) => sandbox.stop({ wait: false }) }, ctx);
	}

	async pause(id: string, ctx: HostCall): Promise<void> {
		await this.#change(id, { what: "the pause", from: ["running"], by: ["pausing"], to: "paused", send: (sandbox) => sandbox.pause({ wait: false }) }, ctx);
	}

	async resume(id: string, ctx: HostCall): Promise<void> {
		await this.#settledPause(id, ctx);
		await this.#change(id, { what: "the wake", from: ["paused"], by: ["starting"], to: "running", send: (sandbox) => sandbox.resume({ wait: false }) }, ctx);
	}

	async delete(id: string, mine: Mine, ctx: HostCall): Promise<void> {
		const machine = await this.#settledPause(id, ctx);
		if (machine === undefined || machine.state === "deleting") return;
		if (!isMine(machine, mine)) throw new HostError("denied", `${machine.name || id} is not deleted: it does not carry both the name and the labels of the machines this caller made`);
		if (machine.state !== "stopped" && machine.state !== "failed") {
			// It may have gone meanwhile, which is what was asked.
			await this.stop(id, ctx).catch((error: unknown) => {
				if (!(error instanceof HostError && error.code === "not_found")) throw error;
			});
		}
		const sandbox = await this.#get(id, ctx);
		if (sandbox === undefined) return;
		const lost = await this.#send(`the delete of ${id}`, () => sandbox.delete(), ctx, true);
		await this.#until(id, "the delete", (state) => state === undefined || state === "deleting", ctx, lost);
		this.#renewed(id);
	}

	async limit(id: string, ms: number, ctx: HostCall): Promise<void> {
		const seconds = limitSeconds(ms);
		const sandbox = await this.#need(id, ctx);
		if (machineOf(sandbox)?.state !== "running") throw new HostError("refused", `the limit of ${id} is set while it runs, and it is ${sandbox.status}`);
		const what = `the limit of ${id}`;
		const before = sandbox.maxTtlSeconds;
		const lost = await this.#send(what, () => sandbox.setTimeout({ timeoutSeconds: seconds, idleTtlSeconds: 0 }), ctx);
		const held = await this.#after(what, lost, () => this.#need(id, ctx));
		// Archil reads back the limit it was given, never the time left. So a lost call is settled only by a new figure.
		if (lost !== undefined && (held.maxTtlSeconds !== seconds || before === seconds)) throw lost;
		// Never longer than asked, and ended by a pause. The vendor caps a session itself, so it may be shorter.
		if (held.maxTtlSeconds !== undefined && held.maxTtlSeconds > 0 && held.maxTtlSeconds <= seconds && held.onTimeout === "pause" && (held.idleTtlSeconds ?? 0) === 0) return;
		throw new HostError("vendor", `Archil holds ${id} to ${held.maxTtlSeconds} s, then ${held.onTimeout}, idle ${held.idleTtlSeconds ?? 0} s, not to the ${seconds} s, then pause, idle 0 s it was given`);
	}

	async deny(id: string, ctx: HostCall): Promise<void> {
		const sandbox = await this.#need(id, ctx);
		const what = `the outbound rule of ${id}`;
		const lost = await this.#send(what, () => sandbox.updateNetwork({ egress: { default: "deny" } }), ctx);
		if (await this.#after(what, lost, () => this.denied(id, ctx))) return;
		if (lost !== undefined) throw lost;
		throw new HostError("refused", `the outbound rule of ${id} does not read "deny everything" after it was set so`);
	}

	async denied(id: string, ctx: HostCall): Promise<boolean> {
		const sandbox = await this.#need(id, ctx);
		return deniesAll(await this.#ask(`the outbound rule of ${id}`, () => sandbox.getNetwork(), ctx));
	}

	async openPort(id: string, port: number, ttlMs: number, ctx: HostCall): Promise<PortOpen> {
		if (!isWhole(port) || port < 1 || port > 65_535) throw new HostError("invalid", `a port is a whole number from 1 to 65535, not ${JSON.stringify(port)}`);
		const seconds = Math.floor(ttlMs / 1000);
		if (!isWhole(seconds) || seconds < 1 || seconds > MAX_TOKEN_S) throw new HostError("invalid", `a port token lives 1 s to 365 days, not ${ttlMs} ms`);
		const sandbox = await this.#need(id, ctx);
		// A token for a sandbox that does not run would let its first request wake it.
		if (machineOf(sandbox)?.state !== "running") throw new HostError("refused", `a port of ${id} opens while it runs, and it is ${sandbox.status}`);
		let made: { hostname: string; token: string } | undefined;
		const lost = await this.#send(`the token for port ${port} of ${id}`, async () => (made = await sandbox.createPortToken(port, { ttl: `${seconds}s` })), ctx);
		if (lost !== undefined) throw lost;
		if (made === undefined || typeof made.token !== "string" || made.token === "" || typeof made.hostname !== "string" || !HOSTNAME.test(made.hostname)) throw new UnclearAnswer(`Archil answered no address or no token for port ${port} of ${id}`);
		return { url: `https://${made.hostname}`, auth: { type: "provider_token", header: TOKEN_HEADER, value: made.token } };
	}

	async closePorts(id: string, ctx: HostCall): Promise<void> {
		const sandbox = await this.#get(id, ctx);
		if (sandbox === undefined) return;
		const what = `the port tokens of ${id}`;
		const tokens = () => this.#ask(what, () => sandbox.listPortTokens(), ctx);
		let lost: UnclearAnswer | undefined;
		for (const token of await tokens()) lost = (await this.#send(`the delete of a port token of ${id}`, () => sandbox.deletePortToken(token.id), ctx, true)) ?? lost;
		const left = await this.#after(what, lost, tokens);
		if (left.length === 0) return;
		throw lost ?? new UnclearAnswer(`${left.length} port token${left.length === 1 ? " is" : "s are"} still there on ${id} after the delete`);
	}

	/** The template, held to what a fork takes from it before anything can be set on the fork. */
	async #template(id: string, ctx: HostCall): Promise<SdkSandbox> {
		const sandbox = await this.#get(id, ctx);
		const no = (why: string) => new HostError("invalid", `the template ${id} is refused: ${why}`);
		if (sandbox === undefined) throw no("Archil has no sandbox of that id");
		if (sandbox.status !== "stopped") throw no(`it is ${sandbox.status}, and a fork comes from a stopped one alone, its disk and never its memory`);
		if (sandbox.onTimeout !== "pause") throw no(`at its limit Archil would ${sandbox.onTimeout ?? "do what it does not say"}, its forks too, and a machine that outlives a run pauses`);
		if (some(sandbox.mounts)) throw no("it mounts a disk, which its forks would share");
		if (some(sandbox.endpoints)) throw no("it holds a service of Archil's that publishes a port, which starts by itself in a fork before its outbound rule can be read");
		const [ports, rule] = await Promise.all([
			this.#ask(`the public ports of ${id}`, () => sandbox.listPorts(), ctx),
			this.#ask(`the outbound rule of ${id}`, () => sandbox.getNetwork(), ctx),
		]);
		if (some(ports)) throw no("a port of it is public");
		if (!deniesAll(rule)) throw no('its outbound rule does not read "deny everything", which a fork starts with');
		return sandbox;
	}

	/** One fork, sent once. A lost answer, or a name in use, is settled by looking for the name. */
	async #forkOnce(source: SdkSandbox, { name, labels }: { name: string; labels: Readonly<Record<string, string>> }, named: () => Promise<SdkSandbox | undefined>, ctx: HostCall): Promise<SdkSandbox> {
		let made: SdkSandbox | undefined;
		let lost: UnclearAnswer | undefined;
		try {
			lost = await this.#send(`the fork ${name}`, async () => (made = await source.fork({ name, labels: { ...labels }, wait: false })), ctx);
		} catch (error) {
			const held = error instanceof HostError && error.status === 409 ? await this.#after(`the fork ${name}`, undefined, named) : undefined;
			if (held === undefined) throw error;
			return held;
		}
		if (lost === undefined && made !== undefined) return made;
		const found = await waitUntil(named, (sandbox) => sandbox !== undefined, this.#wait(Math.min(ctx.timeoutMs, LOOKUP_MS), `a machine named ${name}`, ctx));
		if (found.ok && found.value !== undefined) return found.value;
		throw new UnclearAnswer(`${lost?.message ?? `the fork ${name} had no answer`}; no machine of that name is there yet`, { ended: lost?.ended });
	}

	/**
	 * One change of a machine's state: read first, sent once and only from a state it can be sent from, then waited for. A
	 * change already under way or done is not sent.
	 *
	 * A failed machine that is started may still read "failed" from before. A read of it is this start's own failure once
	 * another state was read since, or where the machine ended later than it had before. Any other is read again, to the bound.
	 */
	async #change(id: string, { what, from, by, to, send }: { what: string; from: LastingState[]; by: LastingState[]; to: LastingState; send: (sandbox: SdkSandbox) => Promise<unknown> }, ctx: HostCall): Promise<void> {
		const sandbox = await this.#need(id, ctx);
		const state = machineOf(sandbox)?.state ?? "deleting";
		if (state === to) return;
		if (!from.includes(state) && !by.includes(state)) throw new HostError("refused", `${what} of ${id} was not sent: it is ${state}`);
		// Taken now: the SDK writes the answer of the call over this handle.
		const endedAt = endOf(sandbox);
		let mayBeOld = state === "failed";
		const over = (read: LastingState | undefined, held: SdkSandbox | undefined): boolean => {
			if (read === "failed") return !mayBeOld || endOf(held) > endedAt;
			mayBeOld = false;
			return read === to || read === "deleting" || read === undefined;
		};
		let now: LastingState | undefined;
		try {
			const lost = from.includes(state) ? await this.#send(`${what} of ${id}`, () => send(sandbox), ctx) : undefined;
			now = await this.#until(id, what, over, ctx, lost);
		} finally {
			this.#renewed(id);
		}
		if (now !== to) throw new HostError(now === undefined || now === "deleting" ? "not_found" : "vendor", `${what} of ${id} did not end ${to}: it is ${now ?? "gone"}`);
	}

	/** The machine once a pause under way has ended: until then Archil takes no resume, stop or delete (its 409). */
	async #settledPause(id: string, ctx: HostCall): Promise<LastingMachine | undefined> {
		const machine = await this.read(id, ctx);
		if (machine?.state !== "pausing") return machine;
		await this.#until(id, "the pause under way", (state) => state !== "pausing", ctx);
		return this.read(id, ctx);
	}

	/** Reads the state until done holds for it. Past the bound the change may still come: an UnclearAnswer. */
	async #until(id: string, what: string, done: (state: LastingState | undefined, sandbox: SdkSandbox | undefined) => boolean, ctx: HostCall, lost?: UnclearAnswer): Promise<LastingState | undefined> {
		const bound = lost === undefined ? ctx.timeoutMs : Math.min(ctx.timeoutMs, LOOKUP_MS);
		const stateOf = (sandbox: SdkSandbox | undefined) => (sandbox === undefined ? undefined : machineOf(sandbox)?.state);
		const read = await waitUntil(() => this.#get(id, ctx), (sandbox) => done(stateOf(sandbox), sandbox), { ...this.#wait(bound, `${what} of ${id}`, ctx), describe: (sandbox) => JSON.stringify(stateOf(sandbox) ?? "gone") });
		if (read.ok) return stateOf(read.value);
		throw new UnclearAnswer(lost === undefined ? read.error.message : `${lost.message}; ${read.error.message}`, { ended: lost?.ended });
	}

	#wait(boundMs: number, what: string, ctx: HostCall) {
		return { boundMs, what, minMs: Math.min(this.#pollMs, boundMs), maxMs: Math.max(this.#pollMs, 2_000), ...(ctx.signal === undefined ? {} : { signal: ctx.signal }) };
	}

	/**
	 * Sends one call that changes something, once. It answers undefined for a clear yes, throws for a clear no, and answers
	 * the UnclearAnswer for anything else, for its caller to settle by a read. A call past its bound is thrown at once: the
	 * SDK may still repeat it, so no state read now would settle it. missingOk: a 404 is a yes.
	 */
	async #send(what: string, call: () => Promise<unknown>, ctx: HostCall, missingOk = false): Promise<UnclearAnswer | undefined> {
		if (ctx.signal?.aborted) throw new HostError("aborted", `${what} was not sent: the caller stopped first`);
		const work = call();
		const ended = work.then(() => {}, () => {});
		const late = await bounded(work.then(() => undefined), ctx).catch((error: unknown) => ({ error }));
		if (late === undefined) return undefined;
		if (late.error instanceof Late) throw new UnclearAnswer(`${what} ${late.error.message}`, { ended });
		const { error } = late;
		const status = statusOf(error);
		if (missingOk && status === 404) return undefined;
		if (unclear(error)) return new UnclearAnswer(`${what} had no clear answer (${wordsOf(error)})`, { status });
		throw new HostError(codeOf(error), `${what} was refused: ${wordsOf(error)}`, status);
	}

	/** The read that settles a change that was sent. Where it fails, nothing says what the change came to: an UnclearAnswer. */
	async #after<T>(what: string, lost: UnclearAnswer | undefined, read: () => Promise<T>): Promise<T> {
		try {
			return await read();
		} catch (error) {
			throw new UnclearAnswer(`${lost?.message ?? `${what} was sent`}, and what came of it can't be read: ${wordsOf(error)}`, { ended: lost?.ended });
		}
	}

	/** Reads something: bounded, and its failure a HostError. The SDK repeats a read by itself, which changes nothing. */
	async #ask<T>(what: string, call: () => Promise<T>, ctx: HostCall): Promise<T> {
		try {
			return await bounded(call(), ctx);
		} catch (error) {
			if (error instanceof Late) throw new HostError(ctx.signal?.aborted ? "aborted" : "timeout", `${what} ${error.message}`);
			throw new HostError(codeOf(error), `${what} failed: ${wordsOf(error)}`, statusOf(error));
		}
	}

	/** A new handle of the sandbox; undefined where Archil has none, or only its record of a deleted one. */
	async #get(id: string, ctx: HostCall): Promise<SdkSandbox | undefined> {
		try {
			const sandbox = await this.#ask(`the read of ${id}`, () => this.#client.sandboxes.get(id), ctx);
			return sandbox.status === "deleted" ? undefined : sandbox;
		} catch (error) {
			if (error instanceof HostError && error.code === "not_found") return undefined;
			throw error;
		}
	}

	async #need(id: string, ctx: HostCall): Promise<SdkSandbox> {
		const sandbox = await this.#get(id, ctx);
		if (sandbox === undefined) throw new HostError("not_found", `Archil has no sandbox ${id}`);
		return sandbox;
	}
}

/** A call that had no answer within its bound, or whose caller stopped waiting. */
export class Late extends Error {}

/** The work's value, or a Late once ctx's bound passes or its signal aborts. The work goes on. */
export async function bounded<T>(work: Promise<T>, { timeoutMs, signal }: HostCall): Promise<T> {
	work.catch(() => {});
	let timer: NodeJS.Timeout | undefined;
	let stop: (() => void) | undefined;
	const late = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Late(`had no answer within ${timeoutMs / 1000} s`)), timeoutMs);
		stop = () => reject(new Late("had no answer before its caller stopped"));
		if (signal?.aborted) stop();
		else signal?.addEventListener("abort", stop, { once: true });
	});
	try {
		return await Promise.race([work, late]);
	} finally {
		clearTimeout(timer);
		if (stop !== undefined) signal?.removeEventListener("abort", stop);
	}
}

function limitSeconds(ms: number): number {
	const seconds = Math.floor(ms / 1000);
	if (!isWhole(seconds) || seconds < MIN_LIMIT_S || seconds > MAX_LIMIT_S) throw new HostError("invalid", `Archil holds a session to 60 s at least and 36 hours at most, not ${ms} ms`);
	return seconds;
}

/** When a sandbox's last session ended, ms; NaN, which is later than nothing, where Archil does not say. */
const endOf = (sandbox: SdkSandbox | undefined): number => dateOf(sandbox?.finishedAt)?.getTime() ?? Number.NaN;

/** A sandbox as a lasting machine; a deleted one is none. */
function machineOf(sandbox: SdkSandbox): LastingMachine | undefined {
	if (sandbox.status === "deleted") return undefined;
	const state = STATES[sandbox.status] ?? "unknown";
	const why = state === "failed" ? sandbox.exitReason || `Archil reads it as ${sandbox.status}` : state === "unknown" ? `Archil reads its state as ${JSON.stringify(sandbox.status)}` : undefined;
	const createdAt = dateOf(sandbox.createdAt);
	return { id: sandbox.id, name: sandbox.name ?? "", labels: { ...(sandbox.labels ?? {}) }, state, ...(why === undefined ? {} : { why }), ...(createdAt === undefined ? {} : { createdAt }) };
}
