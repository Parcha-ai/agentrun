// Typechecked with the serve package (tsconfig.test.json), never run: the plain launch read names no census, so a reader
// that needs one asks a read whose name says so. Each @ts-expect-error below fails the typecheck if its line compiles.
import type { RunLaunchCensusDigestRow, RunLaunchCensusRow, RunLaunchRow, Runs } from "../src/store/store.js";

export async function reads(runs: Runs): Promise<unknown[]> {
  const plain = await runs.launch("run-1");
  const withText = await runs.launchWithCensus("run-1");
  const withDigest = await runs.launchWithCensusDigest("run-1");
  // @ts-expect-error the plain read has no census
  const text = plain.census;
  // @ts-expect-error nor its digest
  const digest = plain.censusDigest;
  // @ts-expect-error a plain row is no row with the census's text
  const asText: RunLaunchCensusRow = plain;
  // @ts-expect-error nor one with its digest
  const asDigest: RunLaunchCensusDigestRow = plain;
  // @ts-expect-error the digest read has no text
  const digestText = withDigest.census;
  // Each census read gives its own, and is a launch row too.
  const own: (string | null)[] = [withText.census, withDigest.censusDigest];
  const rows: RunLaunchRow[] = [withText, withDigest];
  return [text, digest, asText, asDigest, digestText, own, rows];
}
