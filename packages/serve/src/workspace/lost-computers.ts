// A computer with the disk mounted whose end gets no answer is lost: it may still write the agent's folder, so it is on
// record under its agent until it is read back as ended, and no run of that agent starts another computer meanwhile
// (computer-for-claim.ts waits for it, as for an older computer of its own). The server's sweep asks for its end again
// (lost-sweep.ts), and only the reading as ended takes the row away.
import type { ComputerErrorCode } from "@parcha/agentrun-computer";
import type { Settings } from "../store/index.js";

/** The failures of a delete that are no answer: the computer may still be there. */
export const NO_ANSWER: ReadonlySet<ComputerErrorCode> = new Set(["timeout", "unreachable", "vendor", "limit", "not_ready"]);

export const LOST_PREFIX = "lost_computer:";
const ofAgent = (agentId: string): string => `${LOST_PREFIX}${agentId}:`;
export const lostKeyOf = (agentId: string, provider: string, id: string): string => `${ofAgent(agentId)}${provider}:${id}`;

/** `gone`: its shared mount is gone, so it is ended with no save. `epoch`: its claim's, which its disk user has or an
 *  earlier one. `unmadeSince`: since when this server can't make its provider (lost-sweep.ts). */
export type Lost = { readonly agentId: string; readonly runId: string; readonly startedAt: number; readonly provider: string; readonly id: string; readonly since: number; readonly epoch: number; readonly gone?: true; readonly unmadeSince?: number };

export async function noteLost(settings: Pick<Settings, "putIfAbsent">, row: Lost): Promise<void> {
  await settings.putIfAbsent(lostKeyOf(row.agentId, row.provider, row.id), row);
}

/** Whether agent `agentId` has a computer that has not been read back as ended. */
export const hasLost = async (settings: Pick<Settings, "all">, agentId: string): Promise<boolean> => (await settings.all({ prefix: ofAgent(agentId) })).length > 0;
