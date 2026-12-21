// Shared by the warming listener and the ready server. Keep the early listener independent of the host.
import type { statfs } from "node:fs/promises";

/** The free disk under the data directory below which GET /v2/health fails, in MiB, unless AGENTRUN_MIN_FREE_MB says. */
export const MIN_FREE_MIB = 64;

/** AGENTRUN_MIN_FREE_MB as MiB (MIN_FREE_MIB when unset), or undefined when it is no number of MiB, 0 or more. */
export function minFreeMibOf(env: NodeJS.ProcessEnv): number | undefined {
  const mib = env.AGENTRUN_MIN_FREE_MB ? Number(env.AGENTRUN_MIN_FREE_MB) : MIN_FREE_MIB;
  return Number.isFinite(mib) && mib >= 0 ? mib : undefined;
}

/** Bytes available to this process under the data directory, or undefined if the measurement failed. */
export function freeBytesAt(data: string, fsStat: typeof statfs): Promise<number | undefined> {
  return fsStat(data).then((fs) => fs.bavail * fs.bsize, () => undefined);
}

/** A warming listener can still be answering while the server checks an invalid disk floor. */
export function diskCheck(free: number | undefined, minFreeBytes: number | undefined): "ok" | "below_floor" | "cannot_check" {
  return free === undefined || minFreeBytes === undefined ? "cannot_check" : free >= minFreeBytes ? "ok" : "below_floor";
}
