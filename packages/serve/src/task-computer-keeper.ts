// The one place that starts, wakes, pauses, replaces or deletes a computer that lives as long as a coding task. Every
// server of a store has a keeper, and the task's row (store/task-computers.ts) decides which of them acts: a change is
// begun in the store, held there while it runs, and ended there. Nothing about a computer is kept in one server's memory.
//
// How a change goes:
// - It holds the row by a lease, renewed on a timer and once more before every vendor call. A server that lost the row,
//   or could not renew its lease in time, makes no further call and writes nothing.
// - A vendor call with no clear answer is waited out first (UnclearAnswer.ended), then asked once more, and each of them
//   reads the machine's state before it sends anything. Where that has no clear answer either, the change ends in the
//   state it is in, its machine counted as running, for the next use or sweep to go on with.
// - A machine is let in only once its outbound rule was set and read back as "deny", its time limit was set, and a check
//   from inside found no way out. One that fails any of them is stopped before the change does anything else.
// - A row that ends failed, paused or closed ends with its machine read as not running.
// - What is on a task's own machine is saved nowhere else. So a wake that is refused, or whose machine is not let in, ends
//   failed with that machine kept, and the next one goes on with it. Another takes its place only where the vendor has it
//   no more, or reads it as failed or deleting.
//
// Only use() starts or wakes a machine. The sweep, once a minute, compares the rows with the vendor's list, and only ever
// pauses, stops and deletes.
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { type HostCall, type LastingMachine, type LastingMachines, type LastingState, type Mine, UnclearAnswer } from "@parcha/agentrun-computer";
import { type Begun, type NewTaskComputer, ranBy, type TaskChange, type TaskChangeEnd, type TaskComputer, type TaskComputers, type TaskComputerState } from "./store/task-computers.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** The start of every machine's name, and the labels a run's clean-up does not look at: a machine is a keeper's only by both. */
const PREFIX = "agentrun-task-";
const COMPUTER_LABEL = "agentrun.task-computer";
const SERVER_LABEL = "agentrun.task-server";
/** How long a start, wake or rebuild that did not work is left alone. */
const FAILED_REST_MS = MINUTE;
/** The shortest limit a vendor takes for a session. */
const LEAST_LIMIT_MS = MINUTE;
/** An open computer older than this is counted in the log. None is deleted for its age: what is on it is saved nowhere. */
const OLD_MS = 7 * 24 * HOUR;

export interface KeeperSettings {
  /** The most of them that may run at once on this store. */
  readonly mostRunning: number;
  /** The longest one task's machines may run in all. */
  readonly limitMs: number;
  /** It is paused once the agent and the visitors have both been away this long. */
  readonly agentIdleMs: number;
  readonly visitorIdleMs: number;
}
export const KEEPER_SETTINGS: KeeperSettings = { mostRunning: 10, limitMs: 6 * HOUR, agentIdleMs: 5 * MINUTE, visitorIdleMs: 20 * MINUTE };

export interface KeeperOptions {
  readonly rows: TaskComputers;
  readonly machines: LastingMachines;
  /** The store's own id (serverIdOf), on every machine: another store's machines are never touched. */
  readonly storeId: string;
  /** This server, as its changes name it. */
  readonly holder: string;
  /** Checks a running machine from inside, before it is let in: answers where nothing in it reaches the outside, else
   *  throws. An error with the code "refused" says that something does; any other, that it could not be checked. */
  readonly inside: (machineId: string, ctx: HostCall) => Promise<void>;
  readonly settings?: Partial<KeeperSettings>;
  readonly log?: (line: string) => void;
  /** A change's lease; the longest one vendor call takes; the pause before a call is asked again, and before a row that
   *  another server holds is read again. */
  readonly leaseMs?: number;
  readonly callMs?: number;
  readonly againMs?: number;
  readonly pollMs?: number;
}

export type NewComputer = Omit<NewTaskComputer, "id" | "label" | "limitMs">;

/** Why a computer can't be used now. busy: another change of it took longer than its caller waits. failed: it could not be
 *  started. unclear: the vendor gave no clear answer. The others as the record has them (NotBegun). */
export type NotUsed = "missing" | "closing" | "time_up" | "full" | "busy" | "failed" | "unclear";
export type Used = { readonly ok: true; readonly computer: TaskComputer } | { readonly ok: false; readonly why: NotUsed; readonly error?: string; readonly computer?: TaskComputer };

/** What a row in this state needs next, to be of use. A failed one that has a machine of its own is woken (hasOwn). */
const NEXT: Readonly<Record<Exclude<TaskComputerState, "ready" | "closing" | "closed">, "start" | "wake" | "rebuild" | "pause">> = {
  new: "start", starting: "start", failed: "rebuild", rebuilding: "rebuild", paused: "wake", waking: "wake", pausing: "pause",
};
/** Whether a failed row's machine is the task's own, and not one nobody was let in to. */
const hasOwn = (row: TaskComputer): boolean => typeof row.machine?.id === "string";
/** The states in which a machine takes no memory and no processor. */
const resting = (state: LastingState | undefined): boolean => state === undefined || state === "stopped" || state === "failed" || state === "deleting";
/** Whether a ready row's machine is past the moment the vendor should have paused it. */
const overdue = (row: TaskComputer, at: number): boolean => row.limitAt !== null && at >= row.limitAt;
/** Whether nothing in a machine in this state runs, its programs kept or not. */
const still = (state: LastingState | undefined): boolean => state === "paused" || resting(state);
const gone = (state: LastingState | undefined): boolean => state === undefined || state === "failed" || state === "deleting";

const wordsOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;
/** A no that asking again does not change. */
const FINAL = new Set<unknown>(["invalid", "denied", "refused", "not_found"]);

/** Another change has the row, or may have it: this one stops where it is. */
class Lost extends Error {}
/** The task's time ran out while a change brought its machine up. */
class TimeUp extends Error {}

interface HoldOptions {
  readonly leaseMs: number;
  readonly callMs: number;
  readonly againMs: number;
}
/** One change's hold on its row, from its begin to its end. */
class Hold {
  /** The row as the change last wrote it. */
  row: TaskComputer;
  readonly id: string;
  readonly #rows: TaskComputers;
  readonly #options: HoldOptions;
  readonly #lost = new AbortController();
  readonly #timer: NodeJS.Timeout;
  /** Ends the hold once its lease has passed with no renewal, by this server's own clock: a call of several steps stops
   *  between two of them, whether the store went away or this process was held. */
  #expiry: NodeJS.Timeout;

  constructor(rows: TaskComputers, row: TaskComputer, id: string, options: HoldOptions) {
    this.#rows = rows;
    this.row = row;
    this.id = id;
    this.#options = options;
    // A renewal the store does not answer is made again, at the next tick and before the next call.
    this.#timer = setInterval(() => void this.#renew().catch(() => {}), options.leaseMs / 3);
    this.#timer.unref();
    this.#expiry = this.#expires(options.leaseMs);
  }

  async #renew(): Promise<void> {
    const asked = performance.now();
    this.kept(await this.#rows.renew(this.row.id, this.id, this.#options.leaseMs));
    if (this.#lost.signal.aborted) throw this.#gone();
    clearTimeout(this.#expiry);
    this.#expiry = this.#expires(asked + this.#options.leaseMs - performance.now());
  }

  #expires(ms: number): NodeJS.Timeout {
    return setTimeout(() => this.#lost.abort(), Math.max(0, ms)).unref();
  }

  #gone(): Lost {
    return new Lost(`the hold on the computer ${this.row.id} is lost`);
  }

  /** What a write of this change answered, or a Lost where another change has the row. */
  kept<T>(written: T | false | undefined): T {
    if (written !== false && written !== undefined) return written;
    this.#lost.abort();
    throw this.#gone();
  }

  /** One vendor call. It is asked once more after an answer that settles nothing, and its caller's error is the last. */
  async call<T>(send: (ctx: HostCall) => Promise<T>): Promise<T> {
    for (let again = true; ; again = false) {
      await this.#renew();
      try {
        return await send({ timeoutMs: this.#options.callMs, signal: this.#lost.signal });
      } catch (error) {
        // The vendor's client may still be at the call: the row is held until it is not.
        if (error instanceof UnclearAnswer) await error.ended;
        if (this.#lost.signal.aborted) throw this.#gone();
        if (!again || FINAL.has(codeOf(error))) throw error;
        await sleep(this.#options.againMs);
      }
    }
  }

  release(): void {
    clearInterval(this.#timer);
    clearTimeout(this.#expiry);
  }
}

export class TaskComputerKeeper {
  readonly settings: KeeperSettings;
  readonly #rows: TaskComputers;
  readonly #machines: LastingMachines;
  readonly #options: Required<Omit<KeeperOptions, "rows" | "machines" | "settings">>;
  /** The changes this server is making now. */
  readonly #working = new Set<Promise<unknown>>();
  /** How many old computers the log last named. */
  #old = 0;

  constructor({ rows, machines, settings, ...options }: KeeperOptions) {
    this.#rows = rows;
    this.#machines = machines;
    this.settings = { ...KEEPER_SETTINGS, ...settings };
    this.#options = { log: (line) => void process.stderr.write(`agentrun-serve: ${line}\n`), leaseMs: 90_000, callMs: MINUTE, againMs: 1_000, pollMs: 500, ...options };
  }

  /** The task's computer: the one its workspace has under that name, or a new one with no machine yet. */
  async make(made: NewComputer): Promise<TaskComputer> {
    return (await this.#rows.make({ ...made, id: randomBytes(8).toString("hex"), label: randomBytes(16).toString("hex"), limitMs: this.settings.limitMs })).row;
  }

  /**
   * The computer, running: started, woken or rebuilt first where it is not, whichever server does it. The one call that
   * may bring a machine up. It waits waitMs at most, and a change it began goes on after that.
   */
  async use(id: string, who: "agent" | "visitor", cause: string, { waitMs = 5 * MINUTE, signal }: { readonly waitMs?: number; readonly signal?: AbortSignal } = {}): Promise<Used> {
    const until = performance.now() + waitMs;
    // Before anything is read: a pause for idleness that has not begun by now does not begin.
    await this.#rows.seen(id, who);
    for (;;) {
      signal?.throwIfAborted();
      const row = await this.#rows.get(id);
      if (row === undefined) return { ok: false, why: "missing" };
      const no = (why: NotUsed, computer = row, error = computer.error ?? undefined): Used => ({ ok: false, why, computer, ...(error === undefined ? {} : { error }) });
      if (row.closingAt !== null || row.state === "closing" || row.state === "closed") return no("closing");
      let next: "start" | "wake" | "rebuild" | "pause";
      if (row.state === "ready") {
        try {
          if ((await this.#runs(row)) && !overdue(row, await this.#rows.now())) {
            // Its task may have closed, or another change begun, while the vendor was asked.
            if ((await this.#rows.get(id))?.revision === row.revision) return { ok: true, computer: row };
            continue;
          }
        } catch (error) {
          return no("unclear", row, wordsOf(error));
        }
        // Its time is up, or the vendor paused or lost it: the record is put right, then it is woken, if it may be.
        next = "pause";
      } else next = row.state === "failed" && hasOwn(row) ? "wake" : NEXT[row.state];
      if (row.state === "failed" && (await this.#rows.now()) < row.updatedAt + FAILED_REST_MS) return no("failed");
      const begun = await this.#begin(row, next, cause);
      if (begun.ok) {
        const ended = await within(this.#carry(begun.row), until - performance.now(), signal);
        if (ended === "late") return no("busy", begun.row);
        // Its task closed while it came up: a sweep deletes the machine.
        if (ended !== undefined && ended.closingAt !== null) return no("closing", ended);
        if (ended?.state === "ready" && !overdue(ended, await this.#rows.now())) return { ok: true, computer: ended };
        if (ended?.state === "failed") return no("failed", ended);
        if (ended !== undefined && ended.state !== "paused" && ended.state !== "ready") return no("unclear", ended);
        continue;
      }
      if (begun.why === "missing" || begun.why === "closing" || begun.why === "time_up" || begun.why === "full") return no(begun.why);
      if (performance.now() >= until) return no("busy");
      await sleep(this.#options.pollMs);
    }
  }

  /** The task has closed: its machines are deleted, now or by a sweep. Undefined for a computer nobody made. */
  async close(id: string, cause: string): Promise<TaskComputer | undefined> {
    const row = await this.#rows.close(id, cause);
    if (row === undefined || row.state === "closed") return row;
    return (await this.#changed(row, "close", cause)) ?? this.#rows.get(id);
  }

  /**
   * The rows beside the vendor's list, as the server does it once a minute. A change left half done is settled, an idle
   * computer or one at its limit is paused, a closed task's machines are deleted, and a machine that runs though its row
   * says otherwise is paused or stopped.
   */
  async sweep(): Promise<void> {
    // The list first: a row names its machine before the machine is asked for, so each listed machine's row is there.
    const listed = await this.#machines.list({ namePrefix: PREFIX, labels: { [SERVER_LABEL]: this.#options.storeId } }, this.#ctx());
    const { at, rows } = await this.#rows.open();
    const open = new Map(rows.map((row) => [row.id, row]));
    const current = new Map<string, LastingMachine>();
    const strays: LastingMachine[] = [];
    for (const machine of listed) {
      const row = open.get(machine.labels[COMPUTER_LABEL] ?? "");
      if (row !== undefined && (row.state !== "failed" || hasOwn(row)) && row.machine?.name === machine.name) current.set(row.id, machine);
      else strays.push(machine);
    }
    const said = (what: string) => (error: unknown) => this.#options.log(`the task computer ${what}: ${wordsOf(error)}`);
    await Promise.all([
      ...rows.map((row) => this.#checked(row, current.get(row.id), at).catch(said(`${row.id} could not be checked`))),
      ...strays.map((machine) => this.#stray(machine, open).catch(said(`machine ${machine.name} could not be cleaned up`))),
    ]);
    const old = rows.filter((row) => row.createdAt < at - OLD_MS).length;
    if (old !== this.#old) this.#options.log(`${old} task computer${old === 1 ? " is" : "s are"} open and older than 7 days`);
    this.#old = old;
  }

  /** Settles once no change of this server is under way. */
  async idle(): Promise<void> {
    while (this.#working.size > 0) await Promise.all(this.#working);
  }

  /** One open row in a sweep. */
  async #checked(row: TaskComputer, listed: LastingMachine | undefined, at: number): Promise<void> {
    if (row.change !== null && row.change.until > at) return;
    if (row.closingAt !== null) return void (await this.#changed(row, "close", "its task closed"));
    if (row.state === "new") return;
    if (row.state === "ready") {
      if (overdue(row, at)) return void (await this.#changed(row, "pause", "its time limit"));
      // The list is older than the row, so what it says against the row is read once more.
      if (listed?.state !== "running" && !(await this.#runs(row))) return void (await this.#changed(row, "pause", "the vendor does not run it"));
      const { agentIdleMs: agentMs, visitorIdleMs: visitorMs } = this.settings;
      if ((row.agentSeenAt ?? 0) <= at - agentMs && (row.visitorSeenAt ?? 0) <= at - visitorMs) await this.#changed(row, "pause", "idle", { agentMs, visitorMs });
      return;
    }
    if (row.state === "paused" || row.state === "failed") {
      if (still(listed?.state) || still((await this.#machines.read(listed!.id, this.#ctx()))?.state)) return;
      return void (await this.#changed(row, "pause", row.state === "paused" ? "it ran though it was paused" : "it ran though its wake had failed"));
    }
    await this.#changed(row, "pause", "its last change did not end");
  }

  /** A listed machine that is no open row's own: a replaced one, one of a failed or a closed row, or one with no row. */
  async #stray(machine: LastingMachine, open: ReadonlyMap<string, TaskComputer>): Promise<void> {
    const id = machine.labels[COMPUTER_LABEL] ?? "";
    // Closed is for good, and so is a machine's name given up: neither needs the row held.
    if (!open.has(id) && (await this.#rows.get(id))?.state === "closed") return this.#machines.delete(machine.id, this.#mine(id), this.#ctx());
    if (resting(machine.state)) return;
    this.#options.log(`the task computer machine ${machine.name} is ${machine.state} and ${open.has(id) ? "is not its task's any more" : "no task's in this store"}: it is stopped, and kept`);
    await this.#machines.stop(machine.id, this.#ctx());
  }

  /** Whether the vendor runs a ready row's machine now. */
  async #runs(row: TaskComputer): Promise<boolean> {
    const id = row.machine?.id;
    return typeof id === "string" && (await this.#machines.read(id, this.#ctx()))?.state === "running";
  }

  /** Begins a change of the row as it was read. */
  #begin(row: TaskComputer, kind: TaskChange["kind"], cause: string, quiet?: TaskChange["quiet"]): Promise<Begun> {
    const change = { id: randomUUID(), holder: this.#options.holder, leaseMs: this.#options.leaseMs, from: [row.state], revision: row.revision, cause, ...(quiet === undefined ? {} : { quiet }) };
    if (kind === "pause" || kind === "close") return this.#rows.begin(row.id, { ...change, kind });
    // One that is taken over goes on with the machine it asked for, which may be there.
    const another = row.state === "new" || (row.state === "failed" && kind !== "wake");
    return this.#rows.begin(row.id, { ...change, kind, mostRunning: this.settings.mostRunning, ...(another ? { machineName: this.#namer(row.id) } : {}) });
  }

  /** The row once a change of it has ended; undefined where another came first. */
  async #changed(row: TaskComputer, kind: TaskChange["kind"], cause: string, quiet?: TaskChange["quiet"]): Promise<TaskComputer | undefined> {
    const begun = await this.#begin(row, kind, cause, quiet);
    return begun.ok ? this.#carry(begun.row) : undefined;
  }

  /** Makes a change that has begun, to its end, whoever waits for it: the row as it ended, or undefined where another
   *  change took it, or the store could not be written. It never rejects. */
  #carry(row: TaskComputer): Promise<TaskComputer | undefined> {
    const work = this.#carried(row);
    this.#working.add(work);
    void work.finally(() => this.#working.delete(work));
    return work;
  }

  async #carried(row: TaskComputer): Promise<TaskComputer | undefined> {
    const { id, kind } = row.change!;
    const hold = new Hold(this.#rows, row, id, this.#options);
    try {
      const end = await (kind === "close" ? this.#delete(hold) : kind === "pause" ? this.#pause(hold) : kind === "wake" ? this.#wake(hold) : this.#make(hold))
        .catch(async (error: unknown): Promise<TaskChangeEnd> => {
          if (error instanceof TimeUp) return { ...(await this.#pause(hold)), error: wordsOf(error) };
          throw error;
        })
        .catch((error: unknown): TaskChangeEnd => {
          if (error instanceof Lost) throw error;
          return { state: hold.row.state, running: true, error: wordsOf(error) };
        });
      if (end.error !== undefined) this.#options.log(`the task computer ${row.id} is ${end.state} after a ${kind}: ${end.error}`);
      return hold.kept(await this.#rows.end(row.id, id, end));
    } catch (error) {
      this.#options.log(`a ${kind} of the task computer ${row.id} was left to another: ${wordsOf(error)}`);
      return undefined;
    } finally {
      hold.release();
    }
  }

  /** The row's machine, forked and let in. One more is tried where the first is not let in. */
  async #make(hold: Hold): Promise<TaskChangeEnd> {
    for (let again = true; ; again = false) {
      const not = await this.#forked(hold);
      if (not === undefined) return { state: "ready", running: true };
      if (!again || not.final) return { state: "failed", running: false, error: not.why, noneOfItsOwn: true };
      await this.#replace(hold, not.why);
    }
  }

  /** The task's own machine, woken and let in: twice at most, the second time from its disk where the first stopped it.
   *  Where neither works, it is kept as it is for the next wake. Only one that is gone has another in its place. */
  async #wake(hold: Hold): Promise<TaskChangeEnd> {
    const id = hold.row.machine?.id;
    for (let again = true; ; again = false) {
      const machine = typeof id === "string" ? await hold.call((ctx) => this.#machines.read(id, ctx)) : undefined;
      if (machine === undefined || gone(machine.state)) {
        await this.#replace(hold, machine?.why ?? "the vendor has its machine no more");
        return this.#make(hold);
      }
      const why = await this.#up(hold, machine);
      if (why === undefined) return { state: "ready", running: true };
      if (!again) return { state: "failed", running: false, error: why };
    }
  }

  /** Every port token of the row's machine is deleted, then the machine is paused: stopped, where it can't be paused. */
  async #pause(hold: Hold): Promise<TaskChangeEnd> {
    const { row } = hold;
    let machine = row.machine === null ? undefined : row.machine.id === null ? await this.#named(hold) : await hold.call((ctx) => this.#machines.read(row.machine!.id!, ctx));
    if (machine === undefined && row.machine?.id == null) return { state: "failed", running: false, error: "it was never started" };
    if (machine === undefined || gone(machine.state)) return { state: "paused", running: false, error: machine?.why ?? "the vendor has its machine no more" };
    const { id } = machine;
    if (row.machine?.id == null) hold.kept(await this.#rows.found(row.id, hold.id, id));
    let error: string | undefined;
    const kept = (failure: unknown): void => {
      if (failure instanceof Lost) throw failure;
      error = wordsOf(failure);
    };
    // A request with a good token wakes a paused machine, so the tokens go first, and go also where it is paused already.
    // Where one is left, the machine is paused all the same, and the row stays "pausing" for a sweep to go on with.
    const closed = await hold.call((ctx) => this.#machines.closePorts(id, ctx)).then(() => true, (failure: unknown) => (kept(failure), false));
    if (!still(machine.state)) {
      try {
        await hold.call((ctx) => this.#machines.pause(id, ctx));
      } catch (failure) {
        // One that is still on its way may keep its programs yet: the next sweep goes on with it.
        if (failure instanceof UnclearAnswer) throw failure;
        kept(failure);
        await this.#halt(hold, id);
      }
    }
    return { state: closed ? "paused" : "pausing", running: false, ...(error === undefined ? {} : { error }) };
  }

  /** Every machine the task ever had is deleted, and read as gone. While one can't be, the row stays "closing". */
  async #delete(hold: Hold): Promise<TaskChangeEnd> {
    const mine = this.#mine(hold.row.id);
    const left = async () => (await hold.call((ctx) => this.#machines.list(mine, ctx))).filter((machine) => machine.state !== "deleting");
    let failure: unknown;
    for (const machine of await left()) {
      await hold.call((ctx) => this.#machines.delete(machine.id, mine, ctx)).catch((error: unknown) => {
        if (error instanceof Lost) throw error;
        failure ??= error;
      });
    }
    const kept = await left();
    if (kept.length === 0) return { state: "closed", running: false };
    return { state: "closing", running: !kept.every((machine) => still(machine.state)), error: failure === undefined ? `the vendor still has ${kept.length} of its machines` : wordsOf(failure) };
  }

  /** One fork under the row's name, let in; or why not, with nothing of it running. final: another would end the same. */
  async #forked(hold: Hold): Promise<{ readonly why: string; readonly final: boolean } | undefined> {
    const { id, template, machine } = hold.row;
    const name = machine!.name;
    const limitMs = await this.#left(hold);
    let made: LastingMachine;
    try {
      made = await hold.call((ctx) => this.#machines.fork(template, { name, labels: this.#mine(id).labels, limitMs }, ctx));
    } catch (error) {
      if (error instanceof Lost || error instanceof UnclearAnswer) throw error;
      // A clear no to this call says nothing of an earlier one under the same name.
      if ((await this.#named(hold)) !== undefined) throw error;
      return { why: wordsOf(error), final: codeOf(error) === "invalid" };
    }
    hold.kept(await this.#rows.found(id, hold.id, made.id));
    const why = await this.#up(hold, made);
    if (why === undefined) return undefined;
    // Nobody was let in, so nothing of anybody's is on it. Where its delete fails, it stays stopped until the task closes.
    await hold.call((ctx) => this.#machines.delete(made.id, this.#mine(id), ctx)).catch((error: unknown) => {
      if (error instanceof Lost) throw error;
    });
    return { why, final: false };
  }

  /** Runs the machine and checks it before anybody is let in. Why not, with the machine read as not running. */
  async #up(hold: Hold, { id, state }: LastingMachine): Promise<string | undefined> {
    const { row } = hold;
    await this.#left(hold);
    try {
      await hold.call((ctx) => (state === "paused" || state === "pausing" ? this.#machines.resume(id, ctx) : this.#machines.start(id, ctx)));
      await hold.call((ctx) => this.#machines.deny(id, ctx));
      const limitMs = await this.#left(hold);
      await hold.call((ctx) => this.#machines.limit(id, limitMs, ctx));
      hold.kept(await this.#rows.limited(row.id, hold.id, { limitMs, sessionMs: this.#machines.maxLimitMs }));
      await hold.call((ctx) => this.#options.inside(id, ctx));
      return undefined;
    } catch (error) {
      if (error instanceof Lost || error instanceof TimeUp) throw error;
      await this.#halt(hold, id);
      return wordsOf(error);
    }
  }

  /** Stops a machine that runs. It answers only once the machine is read as not running. */
  async #halt(hold: Hold, id: string): Promise<void> {
    const state = (await hold.call((ctx) => this.#machines.read(id, ctx)))?.state;
    if (still(state)) return;
    await hold.call((ctx) => this.#machines.stop(id, ctx)).catch((error: unknown) => {
      if (codeOf(error) !== "not_found") throw error;
    });
  }

  async #replace(hold: Hold, why: string): Promise<void> {
    hold.row = hold.kept(await this.#rows.replace(hold.row.id, hold.id, this.#namer(hold.row.id), why));
  }

  /** The machine there is under the row's name. */
  async #named(hold: Hold): Promise<LastingMachine | undefined> {
    const { name } = hold.row.machine!;
    return (await hold.call((ctx) => this.#machines.list({ ...this.#mine(hold.row.id), namePrefix: name }, ctx))).find((machine) => machine.name === name);
  }

  /** How long the machine may run from now: what the task has left, within what the vendor takes. Throws a TimeUp where
   *  nothing is left. */
  async #left({ row }: Hold): Promise<number> {
    const left = row.limitMs - ranBy({ ...row, limitAt: null }, await this.#rows.now());
    if (left <= 0) throw new TimeUp("the task's computer has run for as long as it may");
    return Math.min(Math.max(left, LEAST_LIMIT_MS), this.#machines.maxLimitMs);
  }

  #ctx(): HostCall {
    return { timeoutMs: this.#options.callMs };
  }

  #namer = (id: string) => (computerCount: number): string => `${PREFIX}${id}-${computerCount}`;

  /** What marks every machine of one task's computer, and nothing else. */
  #mine(id: string): Mine {
    return { namePrefix: `${PREFIX}${id}-`, labels: { [COMPUTER_LABEL]: id, [SERVER_LABEL]: this.#options.storeId } };
  }
}

/** What work answers, or "late" once ms have passed. The work goes on. Rejects where the signal aborts first. */
async function within<T>(work: Promise<T>, ms: number, signal?: AbortSignal): Promise<T | "late"> {
  const waited = new AbortController();
  try {
    return await Promise.race([work, sleep(Math.max(0, ms), "late" as const, { signal: signal === undefined ? waited.signal : AbortSignal.any([signal, waited.signal]) })]);
  } finally {
    waited.abort();
  }
}
