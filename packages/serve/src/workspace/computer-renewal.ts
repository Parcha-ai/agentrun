import type { ComputerError } from "@parcha/agentrun-computer";

/** A claim starts idle or already holding a computer. A pending start without
 *  a computer is the first launch. A pending start with a loss is a remake.
 *  Both keep their promise until the caller's finalizer runs, even on release. */
export interface RenewalState<T> {
  readonly current: T | undefined;
  /** Cleanup belongs to this loss. A failed remake retries the same request
   *  without repeating the cleanup in renew. Only a confirmed end excuses
   *  final release, and only for this exact computer, even if its id is reused. */
  readonly loss?: { readonly error: ComputerError; readonly letGo: boolean; readonly ended?: T };
  readonly pending: Promise<ComputerError | undefined> | undefined;
  /** Successful replacements only. The first launch never consumes one. */
  readonly made: number;
  /** A terminal failure answers further calls. A lazy start also needs the
   *  original thrown value for callers of make. */
  readonly spent?: ComputerError;
  readonly startError?: unknown;
  readonly released: boolean;
}

export type RenewalEvent<T> =
  | { type: "pending"; pending: Promise<ComputerError | undefined> }
  | { type: "started" | "replaced"; computer: T }
  | { type: "lost" | "spent"; error: ComputerError }
  | { type: "start-failed"; cause: unknown; error: ComputerError }
  | { type: "let-go"; ended?: T }
  | { type: "settled" | "released" };

export function initialRenewal<T>(current: T | undefined): RenewalState<T> {
  return { current, made: 0, released: false, pending: undefined };
}

/** Check again after a provider probe. Another call may already have found
 *  the loss, or the same name may now belong to a replacement. */
export function superseded<T>(state: RenewalState<T>, held: T): boolean {
  return held !== state.current || state.loss !== undefined;
}

/** Only the caller starts work. Release prevents publication but retains the
 *  current reference, including while a lost computer is being replaced. */
export function move<T>(state: RenewalState<T>, event: RenewalEvent<T>): RenewalState<T> {
  switch (event.type) {
    case "pending":
      return { ...state, pending: event.pending };
    case "settled":
      return { ...state, pending: undefined };
    case "started":
      return state.released ? state : { ...state, current: event.computer };
    case "start-failed":
      return { ...state, startError: event.cause, spent: event.error };
    case "lost":
      return { ...state, loss: { error: event.error, letGo: false } };
    case "let-go":
      return state.loss ? { ...state, loss: { ...state.loss, letGo: true, ended: event.ended } } : state;
    case "replaced":
      return state.released ? state : { ...state, current: event.computer, loss: undefined, made: state.made + 1 };
    case "spent":
      return { ...state, spent: event.error };
    case "released":
      return { ...state, released: true };
  }
}
