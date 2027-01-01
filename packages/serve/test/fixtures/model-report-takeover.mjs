// A new runner with an empty handoff map, sharing only the store.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { bookCutRequests } from "../../dist/runner/book-cut.js";
import { openPostgresStore, openSqliteStore } from "../../dist/store/index.js";
import { onPostgres, PG_URL, schemaOf } from "../store-target.mjs";

const [file, runId, at] = process.argv.slice(2);
const now = () => Number(at);
const store = onPostgres
  ? await openPostgresStore({ url: PG_URL, schema: schemaOf(file), role: "runner", testClock: now })
  : await openSqliteStore({ file, role: "runner", now });
try {
  const claim = await store.claim(runId, "fresh");
  await bookCutRequests(store.journal(claim), BACKGROUND_CONTEXT, () => store.flush(claim),
    { reports: store.modelReports, claim });
} finally {
  await store.close();
}
