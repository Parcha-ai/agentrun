// A run's file read as text under the run's cut: the one step the served cut read (run-reads-over-store.ts cutRunFile) and
// a lead's read of its worker's file (runner/team-rows.ts) share. Apart from run-file-cut.ts, which the cut worker loads.

import { checkedPath, checkPathLength, checkPlainSegments } from "./home-path.js";
import { censusCut, censusDigest } from "./run-census.js";
import { type RunCut, underCut } from "./run-cut.js";
import { WITHHELD_SIGN_IN } from "./run-view.js";
import type { Store } from "./store/index.js";

/** Why a cut read of a file of an ended run is withheld (403) when its census can't say where the secrets the run was
 *  handed sat in it (run-census.ts censusCut). */
export const WITHHELD_UNCOUNTED = "This run was handed secrets of its own, and its end erased them; this file was not counted at that end as it is now (written or changed since, past the count's limits, or the run ended with no count), so it is not shown cut. Read it raw.";

/** A run's file read under the run's cut: its `text`, and whether anything was cut from it; why it is `withheld`; or that
 *  its bytes are not text (`notText`). */
export type FileUnderCut = { readonly text: string; readonly cut: boolean } | { readonly withheld: string } | { readonly notText: "not UTF-8" | "holds a NUL byte" };

/** Decodes `bytes` as strict UTF-8 without NUL bytes, or returns why it is not text. */
function decodeUtf8Text(bytes: Uint8Array): { readonly text: string } | { readonly notText: "not UTF-8" | "holds a NUL byte" } {
  let text: string;
  try {
    // A byte order mark is kept as the character it is: the text is the file's bytes, as the census counted them.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { notText: "not UTF-8" };
  }
  if (text.includes("\u0000")) return { notText: "holds a NUL byte" };
  return { text };
}

/** Validates a relative path for a local project file before reading or writing it. */
export function safeProjectPath(rel: string): string {
  checkPlainSegments(rel);
  checkedPath(rel, "the project's own");
  checkPathLength(rel);
  return rel;
}

/** Reads a named project's file as UTF-8 text under the server's secret cut, enforcing path safety and UTF-8/NUL checks. */
export async function projectFileUnderCut(
  file: { readonly rel: string; readonly bytes: Uint8Array },
  readCut: () => Promise<RunCut>,
  cutText: (text: string, values: readonly string[]) => string | Promise<string>,
): Promise<FileUnderCut> {
  safeProjectPath(file.rel);
  const decoded = decodeUtf8Text(file.bytes);
  if ("notText" in decoded) return decoded;
  const { text } = decoded;
  const shown = (made: string): FileUnderCut => ({ text: made, cut: made !== text });
  return underCut(readCut, async (cut): Promise<FileUnderCut> => {
    if (cut === "unreadable") return { withheld: WITHHELD_SIGN_IN };
    return shown(await cutText(text, cut.values));
  });
}

/** File `rel` of run `runId`, its bytes `bytes`, as text under the run's cut. `readCut` reads the run's cut (run-cut.ts
 *  runCutValues), and reads it again after the text is cut (underCut), so a value saved meanwhile is cut too. Once an end
 *  erased what the run's caller handed it, the run's census says where those sat (run-census.ts censusCut): a file still
 *  as counted is cut there too, and any other is withheld, as every file is under an unreadable cut. `cutText` cuts the
 *  text of the values and at the census's spans. */
export async function fileUnderCut(store: Pick<Store, "runs">, runId: string, file: { readonly rel: string; readonly bytes: Uint8Array }, sealKey: Buffer | undefined, readCut: () => Promise<RunCut>, cutText: (text: string, values: readonly string[], held?: readonly (readonly [number, number])[]) => string | Promise<string>): Promise<FileUnderCut> {
  const decoded = decodeUtf8Text(file.bytes);
  if ("notText" in decoded) return decoded;
  const { text } = decoded;
  const shown = (made: string): FileUnderCut => ({ text: made, cut: made !== text });
  return underCut(readCut, async (cut): Promise<FileUnderCut> => {
    if (cut === "unreadable") return { withheld: WITHHELD_SIGN_IN };
    if (cut.censusDigest === undefined) return shown(await cutText(text, cut.values));
    // Read here, the one read that cuts by it; the cut names it by digest, so a census written since withholds this
    // answer and the cut read again after it (underCut) builds it anew.
    const census = await store.runs.launchWithCensus(runId).then((row) => row.census, () => null);
    if (census === null || censusDigest(census) !== cut.censusDigest) return { withheld: WITHHELD_UNCOUNTED };
    const held = censusCut(census, file.rel, file.bytes, text, sealKey);
    if (held === "unreadable") return { withheld: WITHHELD_UNCOUNTED };
    return shown(held === "whole" ? "[redacted]" : await cutText(text, cut.values, held));
  });
}
