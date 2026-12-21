// What the kernel cap counts: what the run has spent (null: unknown, never $0), and what each step under way is held at,
// by its own id, until it settles. A model request settles by how it ended, through booking.ts's one rule (answered: its
// cost, else its hold; nothing: 0; lost: its hold; stopped: what streamed, within its hold); a paid call at its charge, or
// its hold when it said none. A step books once: a settle retried answers the first booking. An id may be used again once
// its step has settled: each use holds and books on its own. A settle of an id the ledger never held is refused.
import { bookRequest } from "../../booking.js";
import type { InputRead } from "../../booking.js";
import type { Settled } from "./types.js";

/** A step under way: what it is held at (null with no cap: nothing held, an unknown figure if it never says its cost),
 *  and for a model request what it counts at if stopped having streamed that many. */
export type Hold = { readonly usd: number | null; readonly stoppedPrice?: (streamedTokens: number, input?: InputRead, seenOnly?: boolean, cachedInput?: number) => number };
export type Booking = { readonly usd: number | null; readonly rule: string; readonly receiptKey?: string };

/** The provider's full figure always counts. Keep any excess separately for the
 *  runner's record. It is not another call or a second bill. */
export function overHold(usd: number, held: number | null | undefined): { overHoldUsd?: number } {
  return held != null && usd > held ? { overHoldUsd: usd - held } : {};
}

/** Shared by the live cap and the journal-backed tool ledger. A known charge
 *  (including zero) is final. Only the matching held step can take a report. */
export function amendment(key: string | undefined, receiptKey: string, usd: number, held: number | null | undefined) {
  if (!key || receiptKey !== key || !Number.isFinite(usd) || usd < 0) return;
  return { usd, ...overHold(usd, held) };
}

/** A settle of an id the ledger never held: refused, nothing booked. */
export class StepNotHeld extends Error {
  readonly id: string;
  constructor(id: string) {
    super(`the cap holds no step ${id}: nothing was booked (a step settles under the id it was admitted with)`);
    this.name = "StepNotHeld";
    this.id = id;
  }
}

/** An admit of an id whose last step's end mark (or told mark) is not written yet: refused, nothing held or marked. Its
 *  settle must be retried first, else that retry would settle the new step at the old step's figure. */
export class StepNotSettled extends Error {
  readonly id: string;
  constructor(id: string) {
    super(`the cap's last step ${id} has not finished settling (its end mark is not written): retry its settle before ${id} is used again`);
    this.name = "StepNotSettled";
    this.id = id;
  }
}

export class Ledger {
  #spent: number | null;
  readonly #holds = new Map<string, Hold>();
  /** Each id's last booking: a settle retried after it (its marks failed) answers it, never books again. */
  readonly #booked = new Map<string, Booking>();

  #missing = 0;
  readonly #writing = new Set<string>();
  constructor(spentUsd: number | null, pending?: ReadonlyMap<string, Booking>) {
    this.#spent = spentUsd;
    for (const [id, booking] of pending ?? []) {
      this.#booked.set(id, booking);
      if (booking.usd === null) this.#missing++;
    }
  }

  spent(): number | null {
    return this.#missing ? null : this.#spent;
  }

  held(): number {
    let sum = 0;
    for (const hold of this.#holds.values()) if (hold.usd !== null) sum += hold.usd;
    return sum;
  }

  /** Whether a step is under way under `id`. */
  holds(id: string): boolean {
    return this.#holds.has(id);
  }

  /** Holds a step under `id`: refused while another step holds under it; an id whose step settled is free again. */
  hold(id: string, hold: Hold): void {
    if (this.#writing.has(id)) throw new StepNotSettled(id);
    if (this.#holds.has(id)) throw new Error(`the cap already holds a step ${id}: each step under way holds under its own id`);
    this.#holds.set(id, hold);
    this.#booked.delete(id);
  }

  /** Lets `id`'s hold go with nothing booked: a step that never left (its start mark could not be written). */
  release(id: string): void {
    this.#holds.delete(id);
  }

  /** Lets `id`'s hold go and books what its step ended at, with the rule that gave it. With no step under way under `id`:
   *  the booking of the step that last settled under it (a retried settle), else StepNotHeld. */
  settle(id: string, ended: Settled): Booking {
    const hold = this.#holds.get(id);
    if (!hold) {
      const last = this.#booked.get(id);
      if (last) return last;
      throw new StepNotHeld(id);
    }
    this.#holds.delete(id);
    let booked: Booking;
    if (ended.end === "charged") {
      const said = typeof ended.usd === "number" && Number.isFinite(ended.usd) && ended.usd >= 0;
      booked = { usd: said ? (ended.usd as number) : hold.usd, rule: said ? "charged" : "charged:held",
        ...(!said && ended.receiptKey ? { receiptKey: ended.receiptKey } : {}) };
    } else {
      booked = bookRequest(ended, { ...(hold.usd === null ? {} : { hold: hold.usd }), ...(hold.stoppedPrice ? { stoppedPrice: hold.stoppedPrice } : {}) });
    }
    const usd = booked.usd;
    if (usd === null) this.#missing++;
    else if (this.#spent !== null) this.#spent += usd;
    this.#booked.set(id, booked);
    return booked;
  }

  async amend(id: string, key: string, usd: number, write: (report: { usd: number; overHoldUsd?: number }) => Promise<void>): Promise<number | undefined> {
    const last = this.#booked.get(id);
    if (!last || last.rule !== "charged:held" || this.#writing.has(id)) return;
    const report = amendment(last.receiptKey, key, usd, last.usd);
    if (!report) return;
    this.#writing.add(id);
    try {
      await write(report);
      if (last.usd === null) this.#missing--;
      if (this.#spent !== null) this.#spent += usd - (last.usd ?? 0);
      this.#booked.set(id, { usd, rule: "charged" });
      return usd;
    } finally {
      this.#writing.delete(id);
    }
  }
}
