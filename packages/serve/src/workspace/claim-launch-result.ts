import type { MadeKind, Reach, Replaced } from "./computer-for-claim.js";
import type { RunComputer } from "./run-tools.js";

/** A claim can return before a lazy sandbox is made. Its port reads the
 * live keeper separately, even when the launch already says fresh. */
export interface LaunchResult {
  readonly replaced?: Replaced;
  readonly ownKind?: MadeKind;
  readonly outlives: boolean;
  readonly startedHere: boolean;
  readonly reach?: Reach;
  readonly quiet?: true;
}

type LaunchSource =
  | { source: "none" | "paired" }
  | { source: "browser"; outlives: boolean }
  | { source: "persistent"; reach?: Reach }
  | { source: "left" | "kept"; kind: MadeKind; reach?: Reach; quiet?: true }
  | { source: "fresh"; kind: MadeKind; reach?: Reach; replaced?: Replaced }
  | { source: "lazy"; previous: LaunchResult; reach?: Reach; replaced?: Replaced }
  | { source: "injected"; previous: LaunchResult };

/** A callback can throw after reattachment recorded a kind and reach.
 * A fallback launcher keeps the fields it did not supply itself. */
export function launchResult(from: LaunchSource): LaunchResult {
  switch (from.source) {
    case "none":
      return { startedHere: false, outlives: false };
    case "paired":
      return { startedHere: false, outlives: true };
    case "browser":
      return { startedHere: false, outlives: from.outlives };
    case "persistent":
      return { startedHere: false, outlives: true, reach: from.reach };
    case "left":
    case "kept":
      return { startedHere: false, outlives: false, ownKind: from.kind, reach: from.reach, quiet: from.quiet };
    case "fresh":
      return { startedHere: true, outlives: false, ownKind: from.kind, reach: from.reach, replaced: from.replaced };
    case "lazy":
      return { startedHere: true, outlives: false, ownKind: from.previous.ownKind, reach: from.reach, replaced: from.replaced };
    case "injected":
      return { startedHere: true, outlives: false, ownKind: from.previous.ownKind, reach: from.previous.reach };
  }
}

/** The claim exposes only positive flags, in their original order. */
export function launchFields(result: LaunchResult, computer: RunComputer | undefined) {
  return {
    ...(result.replaced ? { replaced: result.replaced } : {}),
    ...(result.quiet ? { quiet: result.quiet } : {}),
    ...(result.startedHere ? { fresh: true as const } : {}),
    ...(result.outlives ? { outlives: true as const } : {}),
    ...(result.reach && computer && computer.kind !== "browser" ? { reach: result.reach } : {}),
  };
}
