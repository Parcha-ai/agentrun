// A run's cap as a Pay, booking as serve's paidRequest does, for tests that pin what a call's receipt says it spent: each
// fee held at its price (or what `heldOf` says the cap had left), refused unsent where `refuses` says so or where it has
// no price here and its provider is not one the host pays itself (`absorbs`); sent; then settled: at the hold when the
// send threw after the request left, at $0 for one never billed or answered a 4xx other than a 408, else at what the
// request says it cost, never above the hold (settledUsd). A settle `settleFails` names is not written: the hold stands.
// `booked` files each request the cap held: its name, payer, hold and what it settled at ("failed" where the settle
// failed). This file speaks the Pay contract of the code under test; the tests that use it pin only what a call wrote.
import { PaidRefused } from "../../dist/index.js";
import { settledCharge, settledUsd, unpricedRefusal } from "../../dist/server.js";

export function capOf({ heldOf, refuses, absorbs, settleFails } = {}) {
  const booked = [];
  const pay = async (fee, send) => {
    if (refuses?.(fee)) throw new PaidRefused(`the cap does not hold ${fee.name}`);
    if (fee.unpriced && !absorbs?.(fee)) throw new PaidRefused(unpricedRefusal(fee.name));
    const held = heldOf?.(fee) ?? fee.usd;
    const entry = { name: fee.name, by: fee.by, hold: held };
    booked.push(entry);
    let sent;
    try {
      sent = await send(held);
    } catch (error) {
      entry.settled = held;
      throw error;
    }
    if (settleFails?.(fee)) {
      entry.settled = "failed";
      return { kind: "held", usd: held };
    }
    entry.settled = settledUsd(sent, held);
    return settledCharge(sent, held);
  };
  return { pay, booked };
}
