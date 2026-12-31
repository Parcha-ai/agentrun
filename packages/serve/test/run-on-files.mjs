// A run as its start on a computer whose files outlast it leaves it, for a test that has no such computer.
import { join } from "node:path";
import { onPostgres, raw } from "./store-target.mjs";

/** Writes into run `id`'s launch what a start on a computer whose files outlast it says. */
export async function onFiles(data, id, more) {
  const db = await raw(onPostgres ? `pg:${process.env.AGENTRUN_STORE_SCHEMA}` : join(data, "store.sqlite"));
  const { body } = await db.get("SELECT body FROM run_launch WHERE run_id = ?", id);
  await db.run("UPDATE run_launch SET body = ? WHERE run_id = ?", JSON.stringify({ ...JSON.parse(body), ...more }), id);
  await db.close();
}
