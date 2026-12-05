// The session's writer, serialized, written for AgentRun. The adapter opens a new drive on the same writer after an
// interrupt halts the old one, and the halted drive may still have a write in flight (a tool's outcome that finished as
// the interrupt landed). With reads and appends on one chain, the new drive's first read waits for that write, so it
// folds the outcome instead of taking the intent for one a dead process abandoned (which would report a `never` tool
// that ran as "it may or may not have taken effect", and drop its result).
import type { SessionWriter } from "@parcha/agentrun-kernel";

/** `writer` with every read and append run one at a time, in call order. A failed one rejects for its caller only. */
export function serialWriter(writer: SessionWriter): SessionWriter {
  let chain: Promise<unknown> = Promise.resolve();
  const next = <T>(work: () => Promise<T>): Promise<T> => {
    const run = chain.then(work);
    chain = run.catch(() => undefined);
    return run;
  };
  // The barrier goes on the same chain: it syncs what the appends before it wrote.
  // Its cut goes with it: a native journal on a drive of this writer names its records by what the store keeps.
  return { key: writer.key, read: () => next(() => writer.read()), append: (records) => next(() => writer.append(records)), sync: () => next(() => writer.sync()), ...(writer.cut ? { cut: (data: unknown) => writer.cut!(data) } : {}) };
}
