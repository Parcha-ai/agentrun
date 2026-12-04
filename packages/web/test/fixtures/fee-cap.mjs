// A run's cap as a Pay, booking as serve's paidRequest does, for tests that pin what a call's receipt says it spent: each
// fee held at its price (or what `heldOf` says the cap had left), refused unsent where `refuses` says so or where it has
// no price here and its provider is not one the host pays itself (`absorbs`); sent; then settled: at the hold when the
// send threw after the request left, at $0 for one that never left or was answered a 4xx other than a 408, else at what
// the request says it cost, never above the hold. A settle `settleFails` names is not written: the hold stands.
// `booked` files each request the cap held: its name, payer, hold and what it settled at ("failed" where the settle
// failed). This file speaks the Pay contract of the code under test; the tests that use it pin only what a call wrote.
import { PaidRefused, unpricedRefusal } from "../../dist/index.js";

const billed = (status) => (status >= 200 && status < 300) || status === 408 || status >= 500;

export function capOf({ heldOf, refuses, absorbs, settleFails } = {}) {
  const booked = [];
  const pay = async (fee, send, charged, settled) => {
    if (refuses?.(fee)) throw new PaidRefused(`the cap does not hold ${fee.name}`);
    if (fee.unpriced && !absorbs?.(fee)) throw new PaidRefused(unpricedRefusal(fee.name));
    const held = heldOf?.(fee) ?? fee.usd;
    const entry = { name: fee.name, by: fee.by, hold: held };
    booked.push(entry);
    let response;
    try {
      response = await send(held);
    } catch (error) {
      entry.settled = held;
      throw error;
    }
    const said = charged?.();
    const usd = billed(response.status) ? (typeof said === "number" && Number.isFinite(said) && said >= 0 ? Math.min(said, held) : held) : 0;
    if (settleFails?.(fee)) {
      entry.settled = "failed";
      settled?.(false);
    } else {
      entry.settled = usd;
      settled?.(true);
    }
    return response;
  };
  return { pay, booked };
}
