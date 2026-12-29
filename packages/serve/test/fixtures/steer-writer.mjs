// Open without the server ownership lock. Only the converted command transaction may race.
import { openPostgresStore } from "../../dist/store/index.js";
import { AlreadyCommitted } from "../../dist/store/mutation-receipt.js";

const store = await openPostgresStore({ url: process.env.AGENTRUN_TEST_PG_URL, schema: process.argv[2], role: "runner" });
process.on("message", async (receipt) => {
  const body = receipt.answer.body;
  try {
    if (body.mode === "follow_up") await store.runs.reopen("same", { kind: "steer", body }, { epoch: 4, endedAt: 12345, receipt });
    else await store.command("same", { kind: "steer", body }, { receipt });
    process.send(body.message_id);
  } catch (error) {
    if (!(error instanceof AlreadyCommitted)) throw error;
    process.send(error.result.answer.body.message_id);
  }
});
process.send("ready");
