// A claim can reserve a row before it knows whether it will park. The reservation
// and the work that closes the claim have separate lifetimes.
import type { Kept } from "./computer-kept.js";

export type Reservation = {
  readonly row: Kept;
  /** Local time at the stamp. The row's deadline uses the store clock instead. */
  readonly stamped: number;
};

/** The caller starts the work and publishes the original promises here. */
export class ClaimRelease {
  /** One attempt, including a miss or a rejection. A release or leave can join it
   *  to remove a reservation whose park never followed. */
  keeping?: Promise<Reservation | undefined>;

  /** Ordinary release fills this once. Leave and park publish their own close
   *  after checking availability. In particular a park checks before writing the
   *  kept interval and publishes after the write, even if another close intervened. */
  released?: Promise<void>;

  /** Only a claim that has yet to publish a close can offer its computer for
   *  reservation, local handoff or park. Check each offer at the point of use. */
  available<T>(computer: T | undefined): T | undefined {
    return this.released ? undefined : computer;
  }
}
