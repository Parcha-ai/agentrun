// Machines that outlive the run that uses them: a coding task's computer lives as long as the task, over many runs and
// many runners. What such a machine needs of a vendor and a run's machine does not is here: a fork of a prepared one, a
// stop and a start, a pause and a wake the caller decides, the outbound rule set and read back, a time limit the vendor
// holds, and a way into one port with a token that can be taken away.
//
// It is apart from the adapter's own create, attach and release (./hosted/provider.ts), which are a run's: a create whose
// answer was lost deletes what it finds by name, and an attach wakes a paused machine by itself. Here nothing wakes, makes
// or deletes a machine but the call that says so, and a call with no clear answer is never sent again: its caller reads
// the machine's state first.
//
// A caller makes these calls for one machine one at a time, under a lock of its own that every server on its store sees.
import { type HostCall, HostError } from "./host.js";
import type { PortOpen } from "./provider.js";

/**
 * A lasting machine's state as the vendor reads it. failed: it ended without a stop or a pause. Its memory is gone, and
 * its disk is as the vendor last saved it, which a start boots it from. unknown: a state this package has no word for,
 * which is never taken for any other.
 */
export type LastingState = "starting" | "running" | "pausing" | "paused" | "stopping" | "stopped" | "failed" | "deleting" | "unknown";

/** One lasting machine as the vendor reads it now. */
export interface LastingMachine {
	readonly id: string;
	readonly name: string;
	/** Its labels as they were given, never packed: a listing is held to them. */
	readonly labels: Readonly<Record<string, string>>;
	readonly state: LastingState;
	/** The vendor's words for a machine that failed, or its own word for a state unknown here. */
	readonly why?: string;
	/** When the vendor made it, by its clock. */
	readonly createdAt?: Date;
}

/**
 * What marks a machine as its caller's: the start of its name, and every one of these labels. Both, always: a listing
 * answers, and a delete takes, only a machine that carries the two.
 */
export interface Mine {
	readonly namePrefix: string;
	readonly labels: Readonly<Record<string, string>>;
}

export interface ForkRequest {
	/**
	 * The fork's name, which stands for this one request: no two machines have the same, so a fork whose answer was lost is
	 * found by it, and a second call with it answers the first one's machine.
	 */
	readonly name: string;
	/** The fork's labels, in place of the template's. */
	readonly labels: Readonly<Record<string, string>>;
	/** How long it may run before the vendor pauses it (limit). */
	readonly limitMs: number;
}

/**
 * A call that changes a machine and got no clear answer: no answer at all, a server error, or none within its bound. The
 * vendor may have done it. The caller reads the machine's state before it does anything else to it.
 */
export class UnclearAnswer extends HostError {
	/**
	 * Settles once the vendor's client is done with the call. A client may repeat a call by itself after a lost answer, so
	 * until then it may still take effect, over whatever was done since: a caller keeps its lock on the machine until this
	 * settles, and reads the state after it.
	 */
	readonly ended: Promise<void>;
	constructor(message: string, { ended = Promise.resolve(), status }: { ended?: Promise<void>; status?: number } = {}) {
		super("vendor", message, status);
		this.ended = ended;
	}
}

/**
 * The lasting machines of one vendor account. Each call answers, or throws a HostError in words: an UnclearAnswer where
 * the vendor may have done it all the same, or where what it did can't be read; any other where the machine is known not to
 * be as asked. Each vendor call, and then each wait for the state it leads to, takes at most ctx.timeoutMs.
 */
export interface LastingMachines {
	/** The longest limit the vendor holds, ms. */
	readonly maxLimitMs: number;
	/** The machine now; undefined once the vendor has none of that id. Reading one never wakes it. */
	read(id: string, ctx: HostCall): Promise<LastingMachine | undefined>;
	/** Every machine that is the caller's, by name and labels both. */
	list(mine: Mine, ctx: HostCall): Promise<LastingMachine[]>;
	/**
	 * A machine from the disk of a stopped one, answered once the vendor has it: it may still be starting. Its outbound rule
	 * is its template's, so a template is refused (code invalid, nothing made) unless it is stopped, reads "deny", pauses at
	 * its limit, mounts no disk and publishes no port: the fork would have the same from its first moment, before any rule
	 * could be set. The caller still sets and reads back the fork's own rule (deny) before it starts anything there, and its
	 * limit once it runs. After an UnclearAnswer the same request, sent once that has ended, answers the machine if there is
	 * one.
	 */
	fork(template: string, request: ForkRequest, ctx: HostCall): Promise<LastingMachine>;
	/**
	 * Boots a stopped machine from its disk, or a failed one from what the vendor last saved of it. One that runs already is
	 * left as it is. One that fails on its way up is an error. After the start of a failed one the vendor may still read the
	 * failure from before: that is waited out, and where nothing tells it from a new failure within ctx.timeoutMs, the error
	 * is an UnclearAnswer. Once a failed one runs again, its caller sets its outbound rule and reads it back (deny) before
	 * it lets anybody in.
	 */
	start(id: string, ctx: HostCall): Promise<void>;
	/** Ends every process and connection, and keeps the disk. One that is stopped or failed is left as it is. */
	stop(id: string, ctx: HostCall): Promise<void>;
	/** Keeps the memory, the processes and the disk, and closes every connection. One that is paused is left as it is. */
	pause(id: string, ctx: HostCall): Promise<void>;
	/** Runs a paused machine again; a pause still under way is waited out first. One that runs already is left as it is. */
	resume(id: string, ctx: HostCall): Promise<void>;
	/**
	 * Deletes a machine that is the caller's; any other is refused, code denied. One the vendor no longer has is done. One
	 * that runs is stopped first, and stays stopped where the delete itself fails.
	 */
	delete(id: string, mine: Mine, ctx: HostCall): Promise<void>;
	/** Has the vendor pause a running machine this long from now, whatever its caller does, and reads that back. */
	limit(id: string, ms: number, ctx: HostCall): Promise<void>;
	/**
	 * Sets a running machine's outbound rule to "deny everything", then reads the rule the vendor holds by a call of its own.
	 * It answers only where that reads "deny" with nothing allowed over it. A connection open before stays open: only a stop
	 * ends one.
	 */
	deny(id: string, ctx: HostCall): Promise<void>;
	/**
	 * Whether the outbound rule the vendor holds denies everything. Read while the machine runs, is paused or is stopped, as
	 * Archil's reference says. A live sandbox that read failed gave its rule too, the one time that was tried.
	 */
	denied(id: string, ctx: HostCall): Promise<boolean>;
	/**
	 * A way into one port of a running machine, for ttlMs at most: its address and the token the vendor checks on every new
	 * connection. The token is shown this once. After an UnclearAnswer one may be there that nobody holds: closePorts.
	 */
	openPort(id: string, port: number, ttlMs: number, ctx: HostCall): Promise<PortOpen>;
	/**
	 * Takes back every token of the machine, whoever made it: no new connection opens with one. Connections open stay open.
	 * After any error, one of them may still be good.
	 */
	closePorts(id: string, ctx: HostCall): Promise<void>;
}

/** Whether `machine` is its caller's (Mine): a mark with no prefix or no label is nobody's. */
export function isMine(machine: { name: string; labels: Readonly<Record<string, string>> }, mine: Mine): boolean {
	const labels = Object.entries(mine.labels);
	return mine.namePrefix !== "" && labels.length > 0 && machine.name.startsWith(mine.namePrefix) && labels.every(([name, value]) => machine.labels[name] === value);
}
