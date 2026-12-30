// The messages a run's door took from its clients whose turn has not begun yet, in the order they came. A client's stop can
// reach the run before its message's turn has: while the door still holds the message (its check is out), or before the
// session has it. Such a stop is kept here for that message, and the loop stops its turn as it begins it
// (loop/turn-messages.ts sendAfterTurn), so the model is not asked for it. The front writes it on the message's own row too
// (Store.stopWaiting), so a runner that takes the run over in between stops the message as this one would have.
export interface UnbegunMessages {
  /** Sends a client's message to the run (`submit`), waiting here from now until its turn begins. A refused one waits no
   *  longer; one that may have reached the run all the same (`mayHaveReached`) keeps a stop it already has. */
  took(id: string, submit: () => Promise<void>): Promise<void>;
  /** A client's stop that finds no turn running: kept for the oldest message no stop is kept for, or none that its client
   *  was told of. Undefined with none. */
  stopNext(): KeptStop | undefined;
  /** Whether a stop is kept for the message of this id. */
  stopped(id: string): boolean;
  /** The message's turn has begun, or none will: it waits no longer. True when a stop was kept for it. */
  begun(id: string): boolean;
}

/** A stop kept for a message whose turn has not begun. */
export interface KeptStop {
  readonly id: string;
  /** Once the door answered the message: false when it refused it, so there is nothing left to stop. */
  readonly sent: Promise<boolean>;
  /** Whether the message's turn began meanwhile, and was stopped so. */
  used(): boolean;
  /** Its client was not told that it is done. It stays kept, and the client's next stop is this message's again. */
  untold(): void;
}

interface Waiting { stopped: boolean; untold: boolean; used: boolean; sent: Promise<boolean> }

export function unbegunMessages(): UnbegunMessages {
  /** By id, in order. */
  const waiting = new Map<string, Waiting>();
  return {
    took: async (id, submit) => {
      const maybe = (error: unknown) => (error as { mayHaveReached?: unknown } | null)?.mayHaveReached === true;
      const sending = submit();
      const one: Waiting = { stopped: false, untold: false, used: false, sent: sending.then(() => true, maybe) };
      waiting.set(id, one);
      try {
        await sending;
      } catch (error) {
        if (waiting.get(id) === one && (!one.stopped || !maybe(error))) waiting.delete(id);
        throw error;
      }
    },
    stopNext: () => {
      const next = [...waiting].find(([, { stopped, untold }]) => !stopped || untold);
      if (!next) return undefined;
      const [id, one] = next;
      one.stopped = true;
      one.untold = false;
      return { id, sent: one.sent, used: () => one.used, untold: () => void (one.untold = true) };
    },
    stopped: (id) => waiting.get(id)?.stopped === true,
    begun: (id) => {
      const one = waiting.get(id);
      waiting.delete(id);
      if (one?.stopped) one.used = true;
      return one?.stopped === true;
    },
  };
}
