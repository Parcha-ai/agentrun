import type { Command, CommandOutcome } from "../loop-contract.js";

/** Each placement attempt installs its own wake on the same turn.
 *  A refused attempt's resolver cannot wake its replacement. */
export function waitForPlacement(mine: { placed?: () => void }): Promise<void> {
  return new Promise<void>((resolve) => (mine.placed = resolve));
}

/** One queue spans every pass of this claim. */
export function createClaimTurn(said: (error: unknown) => string) {
  /** Resolved once a pass of this claim has sent what its session starts on (the run's input, a follow-up, a recovery),
   *  or found nothing to send: a message handed over while the session is still new waits for it, so it lands after the
   *  run's input, never as the session's first prompt (a message sent as soon as the run's 202 came back). */
  let inputSent: () => void = () => {};
  const startSent = new Promise<void>((resolve) => (inputSent = resolve));

  /** The messages waiting for the run's first input (steer: the session still new, or its learned workflow running first),
   *  placed one after another, in the order they came, once it is sent; `waitingFirst` counts those not placed yet, so a
   *  message after them waits its turn behind them. */
  let afterFirst: Promise<void> = Promise.resolve();
  let waitingFirst = 0;

  return {
    startSent, inputSent,
    get waitingFirst() { return waitingFirst; },
    enqueue(command: Command, placeSteer: (command: Command) => Promise<CommandOutcome>) {
      waitingFirst += 1;
      const placing = afterFirst.then(() => placeSteer(command));
      afterFirst = placing.then(
        () => void (waitingFirst -= 1),
        (error: unknown) => {
          waitingFirst -= 1;
          console.warn(`[runner] a message that waited for the run's first input was not placed: ${said(error)}`);
        },
      );
    },
  };
}
