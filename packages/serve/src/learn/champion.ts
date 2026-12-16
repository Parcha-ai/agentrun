// Choosing what serves from a learned workflow's promotion records: a leaf module, so the store's learning rows
// (store/sqlite/learning-rows.ts) read the champion an offered seed can serve in a purge's transaction without
// importing promote.ts.
import type { PromotionRecord } from "./promote.js";

/** The newest record of `workflow` at `digest`, or undefined. */
export const promotionOf = (records: readonly PromotionRecord[], workflow: string, digest: string): PromotionRecord | undefined =>
  records.findLast((one) => one.workflow === workflow && one.digest === digest);

/** The champion of `workflow`: the newest record of the digest promoted last, while that digest's newest record still
 *  says promote. A newer revision replaying or held never stops it; it stops when a newer revision's check promotes that
 *  one (then the champion), or when its own newest record is a hold (a held revision its owner replays, askReplay, that
 *  promotes wins again). The money rule stops it on its own (runner/workflow-first.ts). A purged run's records are gone
 *  with it (Store.learning purgeRun), so the champion before it serves again. A step-down (PromotionRecord.step_down)
 *  promoted last and held since hands back to the revision it stepped down from, while that one's newest record still
 *  says promote: its fall back is the answer on the agent's model, never the agent. Undefined: none. */
export function championOf(records: readonly PromotionRecord[], workflow: string): PromotionRecord | undefined {
  const last = lastPromotedOf(records, workflow);
  const now = last === undefined ? undefined : promotionOf(records, workflow, last);
  if (now?.decided === "promote") return now;
  const from = now?.decided === "hold" ? now.step_down?.from : undefined;
  const back = from === undefined ? undefined : promotionOf(records, workflow, from);
  return back?.decided === "promote" ? back : undefined;
}

/** The champion of `workflow` (championOf), or the revision that was its champion until its own newest record held it:
 *  the newest record of the digest promoted last, while it says promote or hold. The revision a correction's words name
 *  as the one it reaches (runner/learning-end.ts correctionAppliesOf), a hold already written included. Undefined: none. */
export function servedLastOf(records: readonly PromotionRecord[], workflow: string): PromotionRecord | undefined {
  const last = lastPromotedOf(records, workflow);
  const now = last === undefined ? undefined : promotionOf(records, workflow, last);
  return now?.decided === "promote" || now?.decided === "hold" ? now : undefined;
}

/** The newest promotion of `workflow` at `digest`: the promote record that began its newest run of promote records (its
 *  first, or the first after a record of that digest that was not promote: an owner's replay that promoted a held
 *  revision), or undefined when none was ever promoted. Its `at` names that promotion: an audit row keeps the one serving
 *  when its evidence began (learn/audit.ts promoted_at), and the hold rule counts only the rows of the one serving now,
 *  so a digest its owner's replay promotes again after a hold starts on no rows. */
export function promotionStartOf(records: readonly PromotionRecord[], workflow: string, digest: string): PromotionRecord | undefined {
  let start: PromotionRecord | undefined;
  let streak = false;
  for (const one of records) {
    if (one.workflow !== workflow || one.digest !== digest) continue;
    if (one.decided !== "promote") streak = false;
    else if (!streak) [start, streak] = [one, true];
  }
  return start;
}

/** The digest of `workflow` promoted last: the one of its newest promote record. */
function lastPromotedOf(records: readonly PromotionRecord[], workflow: string): string | undefined {
  return records.findLast((one) => one.workflow === workflow && one.decided === "promote")?.digest;
}
