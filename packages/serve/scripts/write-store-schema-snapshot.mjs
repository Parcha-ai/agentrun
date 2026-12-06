import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { catalogAt, snapshotFile, withFreshSqlite } from "../test/store-schema-snapshot-support.mjs";

assert.deepEqual(process.argv.slice(2), ["--write"], "Pass --write to regenerate the store schema snapshot.");
const snapshot = await withFreshSqlite(catalogAt);
await writeFile(snapshotFile, `${JSON.stringify(snapshot, null, 2)}\n`);
