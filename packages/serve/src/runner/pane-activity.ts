// One pane turn's durable activity projection. The activity clock owns how much work is live; this writer owns what the
// run's journal has published about it. A failed write stays dirty until another clock event asks for the state again.

export type PaneActivityState =
  | { readonly kind: "ready"; readonly published: boolean; readonly desired: boolean }
  | { readonly kind: "writing"; readonly published: boolean; readonly desired: boolean; readonly writing: boolean };

export type PaneActivity = {
  /** Make `busy` the journal's eventual activity. A later request supersedes one whose write is still in flight. */
  want(busy: boolean): void;
};

/** One serialized activity writer, hydrated from the newest committed pane-turn row. */
export function paneActivity(
  published: boolean,
  write: (busy: boolean) => Promise<void>,
  failed: (busy: boolean, error: unknown) => void,
): PaneActivity {
  let state: PaneActivityState = { kind: "ready", published, desired: published };

  const drive = (): void => {
    if (state.kind !== "ready" || state.desired === state.published) return;
    const writing = state.desired;
    state = { kind: "writing", published: state.published, desired: state.desired, writing };
    let result: Promise<void>;
    try {
      result = write(writing);
    } catch (error) {
      const current = state;
      state = { kind: "ready", published: current.published, desired: current.desired };
      failed(writing, error);
      return;
    }
    void result.then(
      () => {
        const current = state;
        if (current.kind !== "writing" || current.writing !== writing) return;
        state = { kind: "ready", published: writing, desired: current.desired };
        drive();
      },
      (error: unknown) => {
        const current = state;
        if (current.kind !== "writing" || current.writing !== writing) return;
        state = { kind: "ready", published: current.published, desired: current.desired };
        failed(writing, error);
      },
    );
  };

  return {
    want(busy) {
      state = { ...state, desired: busy };
      drive();
    },
  };
}
