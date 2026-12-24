// The guards a message to a run is written under, wherever it is written: the console's (routes/run-commands.ts
// sendMessage) and a Codex client's turn on the run's own session (runner/codex-run-front.ts attachMessage). Its harness
// offered; in its agent's delete turn, so it never lands under the run's or the agent's purge (agent-delete.ts runWrite);
// and its text cut of what it hands and of what the run holds, read in that turn.
import { agentWriteTurns } from "./agent-delete.js";
import { getAgent } from "./agents-store.js";
import { ApiError } from "./errors.js";
import { cutHanded, launchValuesOf, WITHHELD_MESSAGE } from "./handed-values.js";
import type { Store } from "./store/store.js";

export interface MessageGuards {
  /** A run on a harness not offered takes no message: it would start a turn (harness-allow.ts). */
  refuseHarness(harness: string): Promise<void>;
  /** `work` in agent `agentId`'s delete turn, the agent and run `runId` read there (agent-delete.ts runWrite). */
  runWrite<T>(agentId: string, runId: string, work: () => Promise<T>): Promise<T>;
  /** `text` cut of `handed` and of what run `runId` holds now (cutHeldOver). */
  cutHeld(runId: string, text: string, handed?: readonly string[]): Promise<string>;
  /** The values run `runId` holds now (heldValuesOver): a message checked before it is written is cut of these, read
   *  before its check, and of what the run holds when it is written. */
  heldValues(runId: string): Promise<readonly string[]>;
}

/** The values run `runId`'s launch holds sealed now. A seal that doesn't open here refuses the words they would cut (409
 *  not_continuable, reason withheld): unread values can't be cut. */
export async function heldValuesOver(store: Pick<Store, "runs">, sealKey: Buffer | undefined, runId: string): Promise<readonly string[]> {
  const held = launchValuesOf(sealKey, runId, (await store.runs.launch(runId)).sealed);
  if (held === "unreadable") throw new ApiError("not_continuable", WITHHELD_MESSAGE, { details: { reason: "withheld" } });
  return held;
}

/** `text`, a person's words written into run `runId`, cut of `handed` and of the values its launch holds sealed now. A
 *  seal that doesn't open here refuses the words (409 not_continuable, reason withheld) and nothing is written: unread
 *  values can't be cut. */
export async function cutHeldOver(store: Pick<Store, "runs">, sealKey: Buffer | undefined, runId: string, text: string, handed: readonly string[] = []): Promise<string> {
  return cutHanded(text, [...handed, ...(await heldValuesOver(store, sealKey, runId))]);
}

/** A runner's delete turns, one set for each store it holds, so its messages to one agent's runs go one at a time. */
const turnsOf = new WeakMap<object, ReturnType<typeof agentWriteTurns>["runWrite"]>();

/** The guards in a runner, which holds no server's: the harness rule `refuseHarness` (its own, harness-loops.ts
 *  refuseHarnessOff), and the delete turn of its own process, the agent read unscoped. A delete or purge in a server's
 *  process is not waited on here, as one in another replica's isn't; it refuses a live run (agent-delete.ts liveOf), and
 *  the turn's reads (the agent purged or being deleted, the run purged) refuse a message after one. */
export function runnerMessageGuards(store: Store, sealKey: Buffer, refuseHarness: MessageGuards["refuseHarness"]): MessageGuards {
  let runWrite = turnsOf.get(store);
  if (!runWrite) {
    const needAgent = async (id: string) => (await getAgent(store, id)) ?? Promise.reject(new ApiError("not_found", `no agent ${id}`));
    runWrite = agentWriteTurns({ store, needAgent }).runWrite;
    turnsOf.set(store, runWrite);
  }
  return { refuseHarness, runWrite, cutHeld: (runId, text, handed) => cutHeldOver(store, sealKey, runId, text, handed), heldValues: (runId) => heldValuesOver(store, sealKey, runId) };
}
