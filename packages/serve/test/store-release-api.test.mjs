import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { sqliteOnly } from "./store-target.mjs";

const fixtures = new URL("./store-fixtures/", import.meta.url);
const recorder = fileURLToPath(new URL("generate-release-answers.mjs", fixtures));
const run = promisify(execFile);

test("released SQLite stores keep the same run API answers after upgrade", sqliteOnly("released SQLite stores"), async (t) => {
  const versions = ["0.1.0-beta.230", "0.1.0-beta.363"];
  const expected = new Map();
  for (const version of versions) {
    const file = `answers-v${version}.json`;
    expected.set(file, await readFile(new URL(file, fixtures), "utf8"));
  }

  const output = await mkdtemp(join(tmpdir(), "store-release-api-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  await run(process.execPath, [recorder, output], { timeout: 90_000 });

  for (const [file, golden] of expected) {
    const actual = await readFile(join(output, file), "utf8");
    if (actual === golden) continue;
    const expectedRows = JSON.parse(golden);
    const actualRows = JSON.parse(actual);
    assert.deepEqual(actualRows.map(({ id }) => id), expectedRows.map(({ id }) => id), `${file}: seeded runs`);
    for (const [i, row] of actualRows.entries()) {
      for (const route of ["run", "listItem", "graph", "timeline"]) {
        assert.ok(JSON.stringify(row[route]) === JSON.stringify(expectedRows[i][route]), `${file}: ${row.id} ${route} changed`);
      }
    }
    assert.fail(`${file}: recording format changed`);
  }
});
