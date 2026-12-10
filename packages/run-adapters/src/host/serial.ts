// The session's writer, serialized, written for AgentRun. The adapter opens a new drive on the same writer after an
// interrupt halts the old one, and the halted drive may still have a write in flight (a tool's outcome that finished as
// the interrupt landed). With reads and appends on one chain, the new drive's first read waits for that write, so it
// folds the outcome instead of taking the intent for one a dead process abandoned (which would report a `never` tool
// that ran as "it may or may not have taken effect", and drop its result).
import type { SessionRecord, SessionWriter } from "../types.js";

/** `writer` with every read and append run one at a time, in call order. A failed one rejects for its caller only.
 *
 *  Appends that arrive together share one commit (group commit): an append joins the group of appends waiting for their
 *  turn on the chain, and the group goes to `writer.append` as one call, its records in call order, once its turn comes. A
 *  read or a sync closes the group, so an append made after one never lands before it. A group the writer
 *  refuses is appended again one caller at a time: an append is one commit (all of its records or none), so each caller
 *  gets the outcome its own records would have had, a fence's or a store's refusal alike. */
export function serialWriter(writer: SessionWriter): SessionWriter {
  let chain: Promise<unknown> = Promise.resolve();
  const next = <T>(work: () => Promise<T>): Promise<T> => {
    const run = chain.then(work);
    chain = run.catch(() => undefined);
    return run;
  };
  type Waiting = { readonly records: readonly SessionRecord[]; readonly done: (error?: unknown) => void };
  /** The appends waiting for their turn: joined by each append until its turn comes or a read, sync or cut closes it. */
  let open: Waiting[] | undefined;
  const commit = async (group: Waiting[]): Promise<void> => {
    if (open === group) open = undefined;
    if (group.length === 1) {
      const [one] = group;
      await writer.append(one!.records).then(() => one!.done(), (error: unknown) => one!.done(error ?? new Error('append failed')));
      return;
    }
    try {
      await writer.append(group.flatMap((one) => one.records));
      for (const one of group) one.done();
    } catch {
      // Nothing of the group was written (one commit): each caller's own records, alone, in order.
      for (const one of group) await writer.append(one.records).then(() => one.done(), (error: unknown) => one.done(error ?? new Error('append failed')));
    }
  };
  const append = (records: readonly SessionRecord[]): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const one: Waiting = { records, done: (error) => (error === undefined ? resolve() : reject(error)) };
      if (open !== undefined) return void open.push(one);
      const group = (open = [one]);
      void next(() => commit(group));
    });
  /** Work that is no append: it closes the waiting group, so no later append joins a commit before it. */
  const alone = <T>(work: () => Promise<T>): Promise<T> => {
    open = undefined;
    return next(work);
  };
  // The barrier goes on the same chain: it syncs what the appends before it wrote.
  // Its cut goes with it: a native journal on a drive of this writer names its records by what the store keeps.
  return { key: writer.key, read: () => alone(() => writer.read()), append, sync: () => alone(() => writer.sync()), ...(writer.cut ? { cut: (data: unknown) => writer.cut!(data) } : {}) };
}
