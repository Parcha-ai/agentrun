// The computers that live as long as a coding task (task_computers), one row each, and what happened to each
// (task_computer_events). The row is where every server on the store agrees: which machine is the task's, what state it is
// in, and who may change it.
//
// One change at a time. begin() takes the row for one change of its state, under an id of its own and a lease on the
// store's clock, and refuses while another change holds it. Everything written during the change names that id, so a server
// whose lease ran out, and whose row another took, writes nothing more. A change whose server went down stays in the row
// with its lease run out: the next to begin takes it over, in the state it was left in, and reads the vendor before it
// does anything.
//
// Two counters. runnerCount goes up each time a runner takes the computer over, so an older runner's commands can be told
// and refused. computerCount goes up each time the task gets another machine, and is in the machine's name, so a name
// stands for one request for a machine and is found again after an answer that was lost.
//
// Running time is counted over the task's whole life, against a limit the row was made with. runningSince is set before
// the call that could start a machine and cleared only once the vendor reads it as not running: a machine nobody is sure
// of counts as running, against the task's limit and against the most that may run at once. While it is set, the only way
// to another machine is replace(), whose caller read the one before as not running.
//
// A row is its workspace's, for good, and who may use the computer is decided by that and never by the run that took it
// last. A task's name is its workspace's own: another workspace's task of the same name is another task.
import { storeNow } from "./fence.js";
import type { SqliteValue, StoreConnection, Tx } from "./sqlite/connection.js";

/** new: no machine was asked for yet. failed: its last start or wake did not work, and nothing of it runs. Where the row
 *  has a machine's id, that machine is the task's own, with its work on it, and the next wake goes on with it; else the
 *  next start makes another. */
export type TaskComputerState = "new" | "starting" | "ready" | "pausing" | "paused" | "waking" | "rebuilding" | "closing" | "closed" | "failed";
export type TaskChangeKind = "start" | "wake" | "pause" | "rebuild" | "close";

/** The state a row is in while a change of this kind holds it. */
const DURING: Readonly<Record<TaskChangeKind, TaskComputerState>> = { start: "starting", wake: "waking", pause: "pausing", rebuild: "rebuilding", close: "closing" };

export interface TaskComputer {
  readonly id: string;
  /** The workspace it was made in, null for one made in none. It never changes. */
  readonly workspace: string | null;
  /** The task it belongs to, in its caller's words, which its workspace has once: one computer each, for good. */
  readonly taskId: string;
  /** What its address starts with. Random, never used again, and the same over every machine the task has. */
  readonly label: string;
  /** The run that took it last. */
  readonly runId: string | null;
  readonly repo: string | null;
  readonly branch: string | null;
  readonly baseCommit: string | null;
  /** The vendor's id of the stopped machine each of its own is a fork of. */
  readonly template: string;
  readonly state: TaskComputerState;
  /** Goes up by one with every write that has an event. */
  readonly revision: number;
  readonly runnerCount: number;
  readonly computerCount: number;
  /** Its machine: the name it was asked for under, and the vendor's id once there is one. */
  readonly machine: { readonly name: string; readonly id: string | null } | null;
  readonly agentSeenAt: number | null;
  readonly visitorSeenAt: number | null;
  /** The longest its machines may run in all, how long they ran so far, and since when one may be running now. */
  readonly limitMs: number;
  readonly ranMs: number;
  readonly runningSince: number | null;
  /** When the vendor pauses the machine by itself, as this store works it out: a vendor may only say what it was asked. */
  readonly limitAt: number | null;
  readonly change: { readonly id: string; readonly kind: TaskChangeKind; readonly holder: string; readonly until: number } | null;
  /** Why it failed, or why its last change did not end as asked. */
  readonly error: string | null;
  /** When its task closed. Set, only a close may change it. */
  readonly closingAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface NewTaskComputer {
  readonly id: string;
  readonly workspace: string | null;
  readonly taskId: string;
  readonly label: string;
  readonly template: string;
  readonly limitMs: number;
  readonly runId?: string;
  readonly repo?: string;
  readonly branch?: string;
  readonly baseCommit?: string;
  readonly cause: string;
}

interface AnyTaskChange {
  readonly id: string;
  /** The server that makes it. */
  readonly holder: string;
  readonly leaseMs: number;
  /** The states it may begin in. */
  readonly from: readonly TaskComputerState[];
  /** Who or what asked for it, for the record. */
  readonly cause: string;
  /** The revision its caller decided on: refused when the row has moved since. */
  readonly revision?: number;
  /** Begins only when the agent and the visitors have both been away this long. */
  readonly quiet?: { readonly agentMs: number; readonly visitorMs: number };
}
/** A change that may start a machine: it is counted from its begin, and held to the task's own limit. */
export interface StartingChange extends AnyTaskChange {
  readonly kind: "start" | "wake" | "rebuild";
  /** The most machines that may run at once on this store. */
  readonly mostRunning: number;
  /** For another machine: computerCount goes up, and the row names the machine this change will ask for. */
  readonly machineName?: (computerCount: number) => string;
}
export interface EndingChange extends AnyTaskChange {
  readonly kind: "pause" | "close";
}
export type TaskChange = StartingChange | EndingChange;

/** Why a change did not begin. moved: another state or revision than asked. busy: another change holds it. closing: its
 *  task has closed. time_up: its machines ran for as long as the task may. running: it asks for another machine while the
 *  one it has may run. full: as many run as may. active: somebody used it meanwhile. */
export type NotBegun = "missing" | "moved" | "busy" | "closing" | "time_up" | "running" | "full" | "active";
export type Begun = { readonly ok: true; readonly row: TaskComputer; readonly at: number } | { readonly ok: false; readonly why: NotBegun; readonly row?: TaskComputer };

/** How a change ended. `running`: whether the vendor may still be running the machine; false only when it was read as not.
 *  One that may run counts, from now where it did not before. */
export interface TaskChangeEnd {
  readonly state: TaskComputerState;
  readonly running: boolean;
  readonly error?: string;
  /** Nobody was let in to the machine it names, so none is the task's own: the row forgets the machine's id. */
  readonly noneOfItsOwn?: true;
}

export interface TaskComputerEvent {
  readonly revision: number;
  readonly at: number;
  readonly kind: string;
  readonly cause: string;
  readonly detail: string | null;
}

type Column = "run_id" | "state" | "runner_count" | "computer_count" | "machine_name" | "machine_id" | "agent_seen_at" | "ran_ms" | "running_since" | "limit_at" | "change_id" | "change_kind" | "change_holder" | "change_until" | "error" | "closing_at";
type Row = Record<string, string | number | null>;
type Move<T> = { readonly set: Partial<Record<Column, SqliteValue>>; readonly event: { readonly kind: string; readonly cause: string; readonly detail?: string }; readonly answer: (row: TaskComputer, at: number) => T };

const number = (value: string | number | null | undefined): number | null => (value === null || value === undefined ? null : Number(value));
const text = (value: string | number | null | undefined): string | null => (value === null || value === undefined ? null : String(value));

function rowOf(row: Row): TaskComputer {
  return {
    id: String(row.id), workspace: text(row.workspace), taskId: String(row.task_id), label: String(row.label),
    runId: text(row.run_id), repo: text(row.repo), branch: text(row.branch), baseCommit: text(row.base_commit),
    template: String(row.template), state: String(row.state) as TaskComputerState, revision: Number(row.revision),
    runnerCount: Number(row.runner_count), computerCount: Number(row.computer_count),
    machine: row.machine_name === null ? null : { name: String(row.machine_name), id: text(row.machine_id) },
    agentSeenAt: number(row.agent_seen_at), visitorSeenAt: number(row.visitor_seen_at),
    limitMs: Number(row.limit_ms), ranMs: Number(row.ran_ms), runningSince: number(row.running_since), limitAt: number(row.limit_at),
    change: row.change_id === null ? null : { id: String(row.change_id), kind: String(row.change_kind) as TaskChangeKind, holder: String(row.change_holder), until: Number(row.change_until) },
    error: text(row.error), closingAt: number(row.closing_at), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
  };
}

/** How long its machines ran in all, at `at`: never past the moment the vendor pauses one by itself. */
export function ranBy(row: Pick<TaskComputer, "ranMs" | "runningSince" | "limitAt">, at: number): number {
  if (row.runningSince === null) return row.ranMs;
  return row.ranMs + Math.max(0, Math.min(at, row.limitAt ?? at) - row.runningSince);
}

/** The columns of a row whose machine does not run any more. */
const stopped = (row: TaskComputer, at: number) => ({ ran_ms: ranBy(row, at), running_since: null, limit_at: null });
/** A task's workspace and name as one value (task_key), which no other pair of the two makes. */
const keyOf = (workspace: string | null, taskId: string): string => JSON.stringify([workspace, taskId]);
const starts = (change: TaskChange): change is StartingChange => change.kind !== "pause" && change.kind !== "close";
const noChange = { change_id: null, change_kind: null, change_holder: null, change_until: null };

export function taskComputers(db: StoreConnection, now: () => number) {
  const d = db.dialect;
  const clockIn = async (tx: Pick<Tx, "get">): Promise<number> => {
    const clock = storeNow(d, now);
    return Number((await tx.get<{ now: number | string }>(`SELECT ${clock.sql} AS now`, ...clock.params))!.now);
  };
  const event = (tx: Tx, id: string, revision: number, at: number, { kind, cause, detail }: Move<unknown>["event"]) =>
    tx.run("INSERT INTO task_computer_events (computer_id, revision, at, kind, cause, detail) VALUES (?, ?, ?, ?, ?, ?)", id, revision, at, kind, cause, detail ?? null);
  /** One write of a row and its event: the row read under its lock, then the clock, then `decide`, which may refuse. */
  const move = <T>(id: string, decide: (row: TaskComputer, at: number, tx: Tx) => Promise<Move<T> | { readonly answer: T }> | Move<T> | { readonly answer: T }, missing: T, before?: (tx: Tx) => Promise<void>): Promise<T> =>
    db.transaction(async (tx) => {
      await before?.(tx);
      const read = await tx.get<Row>(`SELECT * FROM task_computers WHERE id = ?${d.claimOneLock}`, id);
      if (read === undefined) return missing;
      const row = rowOf(read);
      const at = await clockIn(tx);
      const next = await decide(row, at, tx);
      if (!("set" in next)) return next.answer;
      const columns = Object.entries(next.set) as [Column, SqliteValue][];
      const written = await tx.get<Row>(
        `UPDATE task_computers SET ${columns.map(([column]) => `${column} = ?, `).join("")}revision = revision + 1, updated_at = ? WHERE id = ? RETURNING *`,
        ...columns.map(([, value]) => value), at, id,
      );
      const after = rowOf(written!);
      await event(tx, id, after.revision, at, next.event);
      return next.answer(after, at);
    }, { full: true });
  /** One write of a time, with no event. The clock is read once the row is held: a time read before a long wait for
   *  another writer would be written as if it were now. True when it changed the row. */
  const stamp = (id: string, write: (tx: Tx, at: number) => Promise<number>): Promise<boolean> =>
    db.transaction(async (tx) => {
      await tx.get(`SELECT id FROM task_computers WHERE id = ?${d.claimOneLock}`, id);
      return (await write(tx, await clockIn(tx))) === 1;
    });
  const holds = (row: TaskComputer, changeId: string): boolean => row.change?.id === changeId;

  return {
    /** The task's computer: the row its workspace has of that name, or a new one with no machine yet. */
    make(made: NewTaskComputer): Promise<{ readonly row: TaskComputer; readonly made: boolean }> {
      return db.transaction(async (tx) => {
        const at = await clockIn(tx);
        const inserted = await tx.runCounted(
          `INSERT INTO task_computers (id, workspace, task_id, task_key, label, run_id, repo, branch, base_commit, template, state, revision, runner_count, computer_count, agent_seen_at, limit_ms, ran_ms, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', 1, 0, 0, ?, ?, 0, ?, ?) ON CONFLICT (task_key) DO NOTHING`,
          made.id, made.workspace, made.taskId, keyOf(made.workspace, made.taskId), made.label, made.runId ?? null, made.repo ?? null, made.branch ?? null, made.baseCommit ?? null, made.template, at, made.limitMs, at, at,
        );
        if (inserted === 1) await event(tx, made.id, 1, at, { kind: "new", cause: made.cause });
        return { row: rowOf((await tx.get<Row>("SELECT * FROM task_computers WHERE task_key = ?", keyOf(made.workspace, made.taskId)))!), made: inserted === 1 };
      }, { full: true });
    },

    /** By the computer's own id, whatever its workspace: for the server's own work, never for an id a caller gave. */
    async get(id: string): Promise<TaskComputer | undefined> {
      const row = await db.get<Row>("SELECT * FROM task_computers WHERE id = ?", id);
      return row && rowOf(row);
    },

    /** The computer of the task that this workspace, or no workspace (null), has under that name. */
    async ofTask(workspace: string | null, taskId: string): Promise<TaskComputer | undefined> {
      const row = await db.get<Row>("SELECT * FROM task_computers WHERE task_key = ?", keyOf(workspace, taskId));
      return row && rowOf(row);
    },

    /** The store's clock, which every time in a row is by. */
    now: (): Promise<number> => clockIn(db),

    /** Every row that is not closed, the oldest first, and the store's clock as they were read. */
    async open(): Promise<{ readonly at: number; readonly rows: readonly TaskComputer[] }> {
      const at = await clockIn(db);
      return { at, rows: (await db.all<Row>("SELECT * FROM task_computers WHERE state <> 'closed' ORDER BY created_at, id")).map(rowOf) };
    },

    async events(id: string): Promise<readonly TaskComputerEvent[]> {
      const rows = await db.all<Row>("SELECT revision, at, kind, cause, detail FROM task_computer_events WHERE computer_id = ? ORDER BY revision", id);
      return rows.map((row) => ({ revision: Number(row.revision), at: Number(row.at), kind: String(row.kind), cause: String(row.cause), detail: text(row.detail) }));
    },

    /** Takes the row for one change. A change whose lease ran out is taken over: the row keeps the machine it names. */
    async begin(id: string, change: TaskChange): Promise<Begun> {
      const { kind, quiet } = change;
      const starting = starts(change) ? change : undefined;
      if (starting !== undefined && !(typeof starting.mostRunning === "number" && starting.mostRunning >= 0)) throw new Error(`a ${kind} of a task's computer says how many may run at once`);
      const machineName = starting?.machineName;
      return move<Begun>(id, async (row, at, tx) => {
        const no = (why: NotBegun) => ({ answer: { ok: false, why, row } as const });
        if (row.change !== null && row.change.until > at) return no("busy");
        if (row.closingAt !== null && kind !== "close") return no("closing");
        if ((change.revision !== undefined && change.revision !== row.revision) || !change.from.includes(row.state)) return no("moved");
        if (quiet !== undefined && ((row.agentSeenAt ?? 0) > at - quiet.agentMs || (row.visitorSeenAt ?? 0) > at - quiet.visitorMs)) return no("active");
        if (starting !== undefined) {
          if (ranBy(row, at) >= row.limitMs) return no("time_up");
          if (machineName !== undefined && row.runningSince !== null) return no("running");
          // One that may run already has its place.
          if (row.runningSince === null) {
            const running = await tx.get<{ n: number | string }>("SELECT COUNT(*) AS n FROM task_computers WHERE running_since IS NOT NULL");
            if (Number(running!.n) >= starting.mostRunning) return no("full");
          }
        }
        const count = row.computerCount + 1;
        return {
          set: {
            state: DURING[kind], change_id: change.id, change_kind: kind, change_holder: change.holder, change_until: at + change.leaseMs,
            ...(machineName === undefined ? {} : { computer_count: count, machine_name: machineName(count), machine_id: null }),
            ...(starting === undefined ? {} : { running_since: row.runningSince ?? at }),
          },
          event: { kind: DURING[kind], cause: change.cause, detail: change.id },
          answer: (after) => ({ ok: true, row: after, at }),
        };
        // Two servers that start two tasks' machines at once count one after the other.
      }, { ok: false, why: "missing" }, starting === undefined ? undefined : (tx) => d.lockKey(tx, "task_computers.running"));
    },

    /** Keeps the change's hold on the row for leaseMs from now. False once another change has it. */
    renew(id: string, changeId: string, leaseMs: number): Promise<boolean> {
      return stamp(id, (tx, at) => tx.runCounted("UPDATE task_computers SET change_until = ? WHERE id = ? AND change_id = ?", at + leaseMs, id, changeId));
    },

    /** Writes the vendor's id of the change's machine. False once another change has the row. */
    found(id: string, changeId: string, machineId: string): Promise<boolean> {
      return move<boolean>(id, (row) => (!holds(row, changeId) ? { answer: false } : {
        set: { machine_id: machineId }, event: { kind: "machine", cause: changeId, detail: machineId }, answer: () => true,
      }), false);
    },

    /** Writes when the vendor pauses the machine by itself: limitMs from now, and never later than its longest session
     *  (`sessionMs`) from when this one began, which a new limit does not move. False once another change has the row. */
    limited(id: string, changeId: string, { limitMs, sessionMs }: { readonly limitMs: number; readonly sessionMs: number }): Promise<boolean> {
      return move<boolean>(id, (row, at) => (!holds(row, changeId) ? { answer: false } : {
        set: { limit_at: Math.min(at + limitMs, (row.runningSince ?? at) + sessionMs) }, event: { kind: "limit", cause: changeId, detail: String(limitMs) }, answer: () => true,
      }), false);
    },

    /** Another machine in place of the one this change has, which was read as not running: the task's computer is being
     *  rebuilt from here on, whatever the change began as. Undefined once another change has the row. */
    replace(id: string, changeId: string, machineName: (computerCount: number) => string, why: string): Promise<TaskComputer | undefined> {
      return move<TaskComputer | undefined>(id, (row, at) => (!holds(row, changeId) ? { answer: undefined } : {
        set: { ...stopped(row, at), state: "rebuilding", running_since: at, computer_count: row.computerCount + 1, machine_name: machineName(row.computerCount + 1), machine_id: null },
        event: { kind: "replaced", cause: changeId, detail: why },
        answer: (after) => after,
      }), undefined);
    },

    /** Ends the change. Undefined, and nothing written, once another change has the row. */
    end(id: string, changeId: string, { state, running, error, noneOfItsOwn }: TaskChangeEnd): Promise<TaskComputer | undefined> {
      return move<TaskComputer | undefined>(id, (row, at) => (!holds(row, changeId) ? { answer: undefined } : {
        set: { state, ...noChange, ...(running ? { running_since: row.runningSince ?? at } : stopped(row, at)), ...(noneOfItsOwn ? { machine_id: null } : {}), error: error ?? null },
        event: { kind: state, cause: changeId, ...(error === undefined ? {} : { detail: error }) },
        answer: (after) => after,
      }), undefined);
    },

    /** Says that the agent or a visitor uses it now. */
    async seen(id: string, who: "agent" | "visitor"): Promise<void> {
      const column = who === "agent" ? "agent_seen_at" : "visitor_seen_at";
      await stamp(id, (tx, at) => tx.runCounted(`UPDATE task_computers SET ${column} = ${d.greatest}(COALESCE(${column}, 0), ?) WHERE id = ?`, at, id));
    },

    /** A runner takes the computer over for `runId`, a run in `workspace`: runnerCount goes up, and what an older count asks
     *  is refused from now on. Undefined for a computer of another workspace, and once its task has closed. */
    takeOver(id: string, { workspace, runId, cause }: { readonly workspace: string | null; readonly runId: string; readonly cause: string }): Promise<TaskComputer | undefined> {
      return move<TaskComputer | undefined>(id, (row, at) => (row.workspace !== workspace || row.closingAt !== null ? { answer: undefined } : {
        set: { runner_count: row.runnerCount + 1, run_id: runId, agent_seen_at: at },
        event: { kind: "taken_over", cause, detail: String(row.runnerCount + 1) },
        answer: (after) => after,
      }), undefined);
    },

    /** Its task has closed: from now on only a close changes it. Asked again, it answers the row as it is. */
    close(id: string, cause: string): Promise<TaskComputer | undefined> {
      return move<TaskComputer | undefined>(id, (row, at) => (row.closingAt !== null ? { answer: row } : {
        set: { closing_at: at }, event: { kind: "task_closed", cause }, answer: (after) => after,
      }), undefined);
    },
  };
}

export type TaskComputers = ReturnType<typeof taskComputers>;
