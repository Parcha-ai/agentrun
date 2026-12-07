import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { selectedFixtures, withSeededRelease } from "./load-release-store.mjs";

const fixtures = dirname(fileURLToPath(import.meta.url));
const output = resolve(process.argv[2] ?? fixtures);

const identifier = (name) => '"' + name.replaceAll('"', '""') + '"';

// Preserve the release's schema and values. Sort the SQL and avoid SQLite file metadata.
function dump(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    const other = db.prepare("SELECT sql FROM sqlite_schema WHERE type != 'table' AND sql IS NOT NULL ORDER BY type, name").all();
    const sql = ["PRAGMA foreign_keys = OFF;", "BEGIN;", ...tables.map((table) => table.sql + ";")];
    for (const { name } of [...tables, { name: "sqlite_sequence" }]) {
      const columns = db.prepare("SELECT name FROM pragma_table_xinfo(?) WHERE hidden = 0 ORDER BY cid").all(name);
      if (columns.length === 0) continue;
      const names = columns.map((column) => identifier(column.name));
      const table = identifier(name);
      const values = names.map((column, i) => `quote(${column}) AS c${i}`);
      const order = names.map((_, i) => `c${i}`).join(", ");
      if (name === "sqlite_sequence") sql.push(`DELETE FROM ${table};`);
      for (const row of db.prepare(`SELECT ${values.join(", ")} FROM ${table} ORDER BY ${order}`).iterate()) {
        sql.push(`INSERT INTO ${table} (${names.join(", ")}) VALUES (${Object.values(row).join(", ")});`);
      }
    }
    const { user_version: version } = db.prepare("PRAGMA user_version").get();
    sql.push(...other.map((entry) => entry.sql + ";"), `PRAGMA user_version = ${version};`, "COMMIT;");
    return sql.join("\n") + "\n";
  } finally {
    db.close();
  }
}

await mkdir(output, { recursive: true });
for (const { version, seed } of selectedFixtures("sqlite", process.argv.slice(3))) {
  await withSeededRelease(version, undefined, (dataDir) => {
    const file = join(dataDir, "store.sqlite");
    if (seed === "legacy") return copyFile(file, join(output, `store-v${version}.sqlite`));
    const suffix = seed === "release" ? "" : `-${seed}`;
    return writeFile(join(output, `store-v${version}${suffix}.sql`), dump(file));
  }, seed);
}
