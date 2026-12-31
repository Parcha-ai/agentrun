// Which store a test's server really opened, said by the store itself.
import { onPostgres, raw } from "./store-target.mjs";

/** At the end of `t`, before its server stops: how many runs stand in the schema the server was given. Called once the schema is
 *  set and before the server starts. On SQLite it says so. */
export function saysStore(t) {
  const schema = process.env.AGENTRUN_STORE_SCHEMA;
  if (!onPostgres || !schema) return void t.diagnostic(`store: ${onPostgres ? "NO SCHEMA GIVEN" : "sqlite"}`);
  t.after(async () => {
    const db = await raw(`pg:${schema}`);
    try {
      const { n } = await db.get("SELECT count(*) AS n FROM runs");
      t.diagnostic(`store: ${db.kind}, ${n} runs in it`);
    } finally {
      await db.close();
    }
  });
}
