// The two first reads of a run's long text, the same functions whether run inline or in the first-read worker
// (first-read-worker.ts, first-read-pool.ts): whether a run's input is whole under its cut (store-view.ts inputWhole), and
// what the person scrubber counts of a text (person-text.ts counted).
import { isDeepStrictEqual } from "node:util";
import { redactedOutputWhole } from "./key-refusal.js";
import { scrub } from "./secret-cut.js";

/** A count's finds: each cut's kind and offsets, never the text. */
export type Counted = { readonly cuts: readonly { readonly kind: string; readonly start: number; readonly end: number }[]; readonly blocked: boolean };

/** What the person scrubber counts of `text` (count mode): each cut's kind and offsets, and whether it is blocked. */
export async function countOf(text: string): Promise<Counted> {
  const { cuts, blocked } = await scrub(text, { mode: "count" });
  return { cuts: cuts.map(({ kind, start, end }) => ({ kind, start, end })), blocked };
}

/** Whether `input` is exactly as given under the cut of `values`, read whole (redactedOutputWhole: a held value split
 *  across two of its fields withholds it). */
export const wholeUnder = (input: Record<string, unknown>, values: readonly string[]): boolean => isDeepStrictEqual(redactedOutputWhole(input, values), input);

/** A count the scrubber failed for a reason that doesn't pass on its own (secretlint can't load, a rule threw): never
 *  read as "nothing found". Its message is scrubFailure's words (what threw, and the scrubber's own words), never the
 *  text's. A scrub past its time budget is not one: it passes (ScrubOverBudget). */
export class ScrubFailed extends Error {
  override readonly name = "ScrubFailed";
}
