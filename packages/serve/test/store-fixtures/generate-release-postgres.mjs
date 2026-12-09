import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { selectedFixtures, withSeededRelease } from "./load-release-store.mjs";

const output = resolve(process.argv[2] ?? dirname(fileURLToPath(import.meta.url)));
const url = process.env.AGENTRUN_TEST_PG_URL;
if (!url) throw new Error("Set AGENTRUN_TEST_PG_URL to a Postgres 17 test database");

const db = new URL(url);
const dumpEnv = { ...process.env, LC_ALL: "C", TZ: "UTC" };
if (db.username) dumpEnv.PGUSER = decodeURIComponent(db.username);
if (db.password) dumpEnv.PGPASSWORD = decodeURIComponent(db.password);
db.username = "";
db.password = "";
const dumpVersion = execFileSync("pg_dump", ["--version"], { encoding: "utf8" });
if (!/^pg_dump \(PostgreSQL\) 17\./.test(dumpVersion)) throw new Error("The release fixtures use pg_dump 17");

const canonicalSchema = "agentrun_release_fixture";
const identifier = (name) => '"' + name.replaceAll('"', '""') + '"';
const literal = (value) => "'" + value.replaceAll("'", "''") + "'";
const tableIn = (schema, table) => `${identifier(schema)}.${identifier(table)}`;

function schemaSection(schema, section) {
  const dump = execFileSync("pg_dump", ["--dbname", db.href, "--schema", schema, `--section=${section}`,
    "--quote-all-identifiers", "--no-owner", "--no-privileges", "--no-comments", "--encoding=UTF8"],
  { encoding: "utf8", env: dumpEnv });
  // The version banners and psql's random restrict key don't describe the store.
  return dump.replace(/^(?:-- Dumped (?:from|by) .*|\\(?:un)?restrict .*)\n/gm, "").trim();
}

async function dataStatements(client, schema) {
  const { rows: columns } = await client.query(`SELECT table_name, column_name, identity_generation
    FROM information_schema.columns JOIN information_schema.tables USING (table_catalog, table_schema, table_name)
    WHERE table_schema = $1 AND table_type = 'BASE TABLE' AND is_generated = 'NEVER'
    ORDER BY table_name COLLATE "C", ordinal_position`, [schema]);
  const sql = [];
  // Ask Postgres to quote each value, leaving the row sort independent of heap order and the database locale.
  for (const [name, fields] of Object.entries(Object.groupBy(columns, (column) => column.table_name))) {
    const table = tableIn(schema, name);
    const names = fields.map(({ column_name }) => identifier(column_name));
    const values = names.map((name) => `quote_nullable(${name})`).join(", ");
    const identity = fields.some(({ identity_generation }) => identity_generation === "ALWAYS") ? " OVERRIDING SYSTEM VALUE" : "";
    const { rows } = await client.query(`SELECT concat_ws(', ', ${values}) AS row_sql FROM ${table}`);
    for (const row of rows.map(({ row_sql }) => row_sql).sort()) {
      sql.push(`INSERT INTO ${table} (${names.join(", ")})${identity} VALUES (${row});`);
    }
  }
  const { rows: sequences } = await client.query(`SELECT c.relname AS name FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = $1 AND c.relkind = 'S' ORDER BY c.relname COLLATE "C"`, [schema]);
  for (const { name } of sequences) {
    const sequence = tableIn(schema, name);
    const { rows: [{ last_value, is_called }] } = await client.query(`SELECT last_value, is_called FROM ${sequence}`);
    sql.push(`SELECT pg_catalog.setval(${literal(sequence)}, ${last_value}, ${is_called});`);
  }
  return sql.join("\n");
}

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  const { rows: [{ server_version_num }] } = await client.query("SHOW server_version_num");
  if (Math.floor(Number(server_version_num) / 10000) !== 17) throw new Error("The release fixtures use Postgres 17");
  await client.query("SET standard_conforming_strings = on; SET bytea_output = 'hex'; SET DateStyle = 'ISO'; SET IntervalStyle = 'postgres'; SET TimeZone = 'UTC'");
  await mkdir(output, { recursive: true });
  for (const { version, seed } of selectedFixtures("postgres", process.argv.slice(3))) {
    const schema = `release_${randomBytes(8).toString("hex")}`;
    try {
      await withSeededRelease(version, { url, schema }, async () => {
        const data = await dataStatements(client, schema);
        const dump = [schemaSection(schema, "pre-data"), data, schemaSection(schema, "post-data")].join("\n\n") + "\n";
        await writeFile(join(output, `store-postgres-v${version}.sql`), dump.replaceAll(schema, canonicalSchema));
      }, seed);
    } finally {
      await client.query(`DROP SCHEMA IF EXISTS ${identifier(schema)} CASCADE`);
    }
  }
} finally {
  await client.end();
}
