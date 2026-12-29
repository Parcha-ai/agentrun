import type { MadeKind, Replaced } from "./computer-for-claim.js";
import type { Kept } from "./computer-kept.js";

/** What the launch knows after trying to take the parked computer.
 * A refusal can accompany either answer about the keeper or no answer.
 * Only a successful restore gives the launch a receipt for finishing the
 * row. A missing keeper can be reported even when the restore failed. */
export type KeptResult =
  | { readonly reason: "unknown" | "lost"; readonly refused: boolean; readonly receipt?: Kept }
  | { readonly reason: "elsewhere"; readonly refused: boolean; readonly receipt: Kept }
  | { readonly reason: "lapsed"; readonly refused: false; readonly receipt?: never };

export const noKeptReason: KeptResult = { reason: "unknown", refused: false };

/** Expiry is checked only on paths that did not take the computer. */
export function expiryResult(expired: boolean): KeptResult {
  return expired ? { reason: "lapsed", refused: false } : noKeptReason;
}

/** Save the exact taking row before reading the keeper. Even a lookup that
 * throws must leave a successful restore available to the delete callback. */
export function restoredResult(result: KeptResult, row: Kept): KeptResult {
  return { reason: "unknown", refused: result.refused, receipt: row };
}

/** A rejected presence read counts as present. A read never made gives no
 * answer. Only a restored row can be left for a live keeper to end. */
export function keeperResult(result: KeptResult, there: boolean | undefined): KeptResult {
  if (there === undefined || result.reason === "lapsed") return result;
  if (!there) return { ...result, reason: "lost" };
  if (!result.receipt) return result;
  return { reason: "elsewhere", receipt: result.receipt, refused: result.refused };
}

/** Expiry explains a replacement but alone does not establish one. */
export function provesReplacement(result: KeptResult): boolean {
  return result.refused || result.reason === "lost" || result.reason === "elsewhere";
}

/** Keep the order of the fields in the notification and claim result. */
export function replacementOf(result: KeptResult, kind: MadeKind, folder: Replaced["folder"]): Replaced {
  const { reason, refused } = result;
  return {
    kind,
    ...(folder ? { folder } : {}),
    ...(reason === "lost" ? { lost: true as const }
      : reason === "elsewhere" ? { elsewhere: true as const }
      : reason === "lapsed" ? { lapsed: true as const } : {}),
    ...(refused ? { refused: true as const } : {}),
  };
}
