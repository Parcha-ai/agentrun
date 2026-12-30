// A claim can reserve a row before it knows whether it will park. The reservation
// and the work that closes the claim have separate lifetimes.
import type { Kept } from "./computer-kept.js";

export type Reservation = {
  readonly row: Kept;
  /** Local time at the stamp. The row's deadline uses the store clock instead. */
  readonly stamped: number;
  /** How long from the stamp it is kept: KEEP_MS, or less where the park gave a deadline (ClaimComputer.keepRow). */
  readonly keepMs: number;
};

/** The caller starts the work and publishes the original promises here. */
export class ClaimRelease {
  #keeping: Promise<Reservation | undefined> | undefined;
  #released: Promise<void> | undefined;

  /** One attempt, including a miss or a rejection. */
  reserve(start: () => Promise<Reservation | undefined>): Promise<Reservation | undefined> {
    return (this.#keeping ??= start());
  }

  /** The reservation as it reads after its row was written again. */
  rewritten(reservation: Reservation): Reservation {
    this.#keeping = Promise.resolve(reservation);
    return reservation;
  }

  /** Release and leave remove a reservation whose park never followed.
   *  A failed attempt has no row for them to remove. */
  reserved(): Promise<Reservation | undefined> | undefined {
    return this.#keeping?.catch(() => undefined);
  }

  /** Join the currently published close, even if it failed. */
  release(start: () => Promise<void>): Promise<void> {
    return (this.#released ??= start());
  }

  /** Leave and park check availability before starting their close. A park
   *  publishes after writing the kept interval, even if another close intervened. */
  publish(close: Promise<void>): Promise<void> {
    this.#released = close;
    return close;
  }

  /** Only a claim that has yet to publish a close can offer its computer for
   *  reservation, local handoff or park. Check each offer at the point of use. */
  available<T>(computer: T | undefined): T | undefined {
    return this.#released ? undefined : computer;
  }
}
