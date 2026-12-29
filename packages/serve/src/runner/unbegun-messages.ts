// The messages a run's door took from its clients whose turn has not begun yet, in the order they came. A client's stop can
// reach the run before its message's turn has: while the door still holds the message (its check is out), or before the
// session has it. Such a stop is kept here for that message, and the loop stops its turn as it begins it
// (loop/turn-messages.ts sendAfterTurn), so the model is not asked for it.
export interface UnbegunMessages {
  /** Sends a client's message to the run (`submit`), waiting here from now until its turn begins. A refused one waits no
   *  longer; one that may have reached the run all the same (`mayHaveReached`) keeps a stop it already has. */
  took(id: string, submit: () => Promise<void>): Promise<void>;
  /** A client's stop that finds no turn running: kept for the oldest message no stop is kept for. False with none. */
  stopNext(): boolean;
  /** Whether a stop is kept for the message of this id. */
  stopped(id: string): boolean;
  /** The message's turn has begun, or none will: it waits no longer. True when a stop was kept for it. */
  begun(id: string): boolean;
}

export function unbegunMessages(): UnbegunMessages {
  /** By id, in order: whether a stop is kept for it. */
  const waiting = new Map<string, boolean>();
  return {
    took: async (id, submit) => {
      waiting.set(id, false);
      try {
        await submit();
      } catch (error) {
        if (!waiting.get(id) || (error as { mayHaveReached?: unknown } | null)?.mayHaveReached !== true) waiting.delete(id);
        throw error;
      }
    },
    stopNext: () => {
      const next = [...waiting].find(([, stopped]) => !stopped);
      if (next) waiting.set(next[0], true);
      return next !== undefined;
    },
    stopped: (id) => waiting.get(id) === true,
    begun: (id) => {
      const stopped = waiting.get(id) === true;
      waiting.delete(id);
      return stopped;
    },
  };
}
