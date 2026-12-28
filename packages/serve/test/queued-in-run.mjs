// Whether a person's message is queued in the program for run `runId` (pi's own queue, kept in the run's journal), or
// already placed. Its command row says taken only once the program places it, which waits for the answer in flight.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";

/** Whether the message whose words hold `text` is queued for the run, or placed. `store`: any role's. */
export async function queuedInRun(store, runId, text) {
  const row = await store.runs.get(runId);
  const journal = store.journal({ runId, runner: "test-reader", epoch: row.epoch, until: 0, from: row.state });
  for (const command of await store.commands(runId, 0)) {
    if (command.kind !== "steer" || !JSON.stringify(command.body).includes(text)) continue;
    if ((await journal.submissionByRequest(ROOT_CONVERSATION_ID, `agentrun:command:${command.id}`, BACKGROUND_CONTEXT)) !== undefined) return true;
  }
  return false;
}
