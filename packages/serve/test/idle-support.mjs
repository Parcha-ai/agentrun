// The rows of a held run's idle bound (idle-pause.ts), for the attach suites of the tools whose run ends at it.
import { join } from "node:path";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { HOST_PHASE } from "../dist/timeline/index.js";
import { IDLE_PAUSED_WORDS } from "../dist/idle-pause.js";
import { raw } from "./store-target.mjs";

/** Run `id`, held for its terminal, paused as a server from before these runs ended idle paused it (`data`, `store`: the
 *  server's): its claim taken from its runner, the pause written to its journal and its row, then let go. */
export async function pauseAsBefore({ data, store }, id) {
  const { epoch } = await store.runs.get(id);
  const until = Date.now() + 60_000;
  const db = await raw(join(data, "store.sqlite"));
  const taken = await db.run("UPDATE runs SET runner = 'earlier', claimed_until = ?, epoch = epoch + 1 WHERE id = ? AND epoch = ? AND state = 'running'", until, id, epoch);
  await db.close();
  if (Number(taken.changes) !== 1) throw new Error(`run ${id} was not held: ${JSON.stringify(await store.runs.get(id))}`);
  const claim = { runId: id, runner: "earlier", epoch: epoch + 1, until, from: "running" };
  const journal = store.journal(claim);
  const entry = { id: await journal.mintId(), conversationId: ROOT_CONVERSATION_ID, kind: HOST_PHASE, data: { summary: IDLE_PAUSED_WORDS, at: Date.now() } };
  await commitWrites(journal, [{ type: "entry", value: entry }], BACKGROUND_CONTEXT);
  await store.runs.update(claim, { state: "parked", summary: IDLE_PAUSED_WORDS });
  await store.release(claim, { state: "parked" });
}
