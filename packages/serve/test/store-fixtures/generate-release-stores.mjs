import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mock } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fixtureTime, seedStore } from "./seed-release-store.mjs";

const fixtures = dirname(fileURLToPath(import.meta.url));
const output = resolve(process.argv[2] ?? fixtures);
const packageName = "@parcha/agentrun-serve";
const versions = ["0.1.0-beta.230", "0.1.0-beta.363"];

// Follow the named imports in the published bundle, whose chunk names include hashes.
async function importedFrom(file, name) {
  const source = await readFile(file, "utf8");
  for (const [, bindings, specifier] of source.matchAll(/import\s*\{([^{}]*)\}\s*from\s*"([.][^"]+[.]js)";/g)) {
    if (bindings.split(",").some((binding) => binding.trim().split(/\s+as\s+/).at(-1) === name)) {
      return resolve(dirname(file), specifier);
    }
  }
  throw new Error(`The installed bundle's ${file} does not import ${name}`);
}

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

async function generate(version) {
  const work = await mkdtemp(join(tmpdir(), "agentrun-release-store-"));
  try {
    const install = join(work, "install");
    const dataDir = join(work, "data");
    await Promise.all([mkdir(install), mkdir(dataDir)]);
    execFileSync("npm", ["install", "--prefix", install, "--ignore-scripts", "--no-audit", "--no-fund", `${packageName}@${version}`], { stdio: "inherit" });
    const dependenciesPath = join(install, "seed-dependencies.mjs");
    await writeFile(dependenciesPath, [
      'export { commitWrites } from "@earendil-works/pi-durable/testing";',
      'export { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";',
    ].join("\n"));
    const dependencies = await import(pathToFileURL(dependenciesPath));
    const packageDir = join(install, "node_modules", packageName);
    const server = await importedFrom(join(packageDir, "dist/index.js"), "startServe");
    const store = await importedFrom(server, "openStore");
    mock.timers.enable({ apis: ["Date"], now: fixtureTime });
    try {
      const { openStore } = await import(pathToFileURL(store));
      const writer = await openStore({ dataDir, role: "server", now: () => fixtureTime, url: "", env: {} });
      try {
        await seedStore(writer, dependencies);
        await writer.flush();
      } finally {
        await writer.close();
      }
    } finally {
      mock.timers.reset();
    }
    await writeFile(join(output, `store-v${version}.sql`), dump(join(dataDir, "store.sqlite")));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

await mkdir(output, { recursive: true });
for (const version of versions) await generate(version);
