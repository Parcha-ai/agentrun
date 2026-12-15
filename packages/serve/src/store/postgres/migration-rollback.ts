import { createHash } from "node:crypto";
import type pg from "pg";
import type { AppliedRow, Migration } from "./migrate.js";
import { alterTable, breakingIn, statements } from "./migration-lint.js";

type Check = { readonly table: string; readonly name: string };
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

// The same bytes for a build and its fully applied ledger. pg reads BIGINT as a string by default.
export function digest(files: readonly AppliedRow[]): string {
  return sha256(JSON.stringify(files.map(({ version, name, sha256 }) => [Number(version), name, sha256])));
}

// Passing the forward migration policy alone is insufficient: it allows retiring objects and bounded rewrites.
// Recognize only additions and the exact bookkeeping update. A review can cover a registered constraint's
// effect on older writes, never an arbitrary statement or procedural body.
function expansion(m: Migration, checks: readonly Check[]): boolean {
  const header = m.sql.split("\n").map(line => line.trim()).find(line => line !== "");
  const reviewed = header === "-- rollback: compatible";
  if (/^\s*--\s*contract:/im.test(m.sql)) return false;
  if ((m.sql.match(/^\s*--\s*rollback:/gim)?.length ?? 0) !== (reviewed ? 1 : 0)) return false;
  if (m.check !== undefined) {
    const preflight = statements(m.check);
    if (!reviewed || preflight.length !== 1 || preflight[0].words[0].toLowerCase() !== "select") return false;
    if (preflight[0].words.some(word => word.toLowerCase() === "into")) return false;
  }
  const sql = statements(m.sql);
  return sql.length > 0 && sql.every(statement => {
    if (breakingIn(statement).length) return false;
    const words = statement.words.map(word => word.startsWith('"') ? word : word.toLowerCase());
    if (words.join(" ") === `update store_meta set schema_version = ${m.version} where singleton = 1`) return true;
    if (words[0] === "create" && words[1] === "table") {
      const table = words[2] === "if" ? 5 : 2;
      return words[table + 1] === "(" && words.at(-1) === ")" &&
        !words.some(word => ["as", "inherits", "references", "partition"].includes(word));
    }
    if (words[0] !== "alter" || words[1] !== "table") return false;
    const { table, qualified, actions } = alterTable(words);
    return !qualified && actions.every(action => {
      if (action[0] !== "add") return false;
      if (action[1] === "constraint") {
        return reviewed && ["check", "foreign"].includes(action[3]) &&
          checks.some(c => c.table === table && c.name === action[2]);
      }
      return !action.some(word => ["constraint", "check", "references", "unique", "primary", "exclude", "generated"].includes(word));
    });
  });
}

// Canonical text makes unknown fields, unsupported formats and damage to the validation list fail closed.
// The checksum detects corruption. As with the migration hashes themselves, the ledger writer is trusted.
function encode(ledgerSha256: string, checks: string[]): string {
  const record = { formatVersion: 1, ledgerSha256, checks };
  return JSON.stringify({ ...record, checksum: sha256(JSON.stringify(record)) });
}

export function rollbackEvidence(m: Migration, migrations: readonly Migration[], checks: readonly Check[]): string | null {
  if (m.sha256 !== sha256(m.sql) || !expansion(m, checks)) return null;
  return encode(digest(migrations.slice(0, m.version)), checks.map(c => `${c.table}.${c.name}`));
}

export interface Rollback {
  readonly formatVersion: 1;
  readonly compatible: true;
  readonly prefixSha256: string;
  readonly verifiedLedgerSha256: string;
}

/** Only a newer ledger reaches here. ledgerOf already checked numbering and the known file hashes. */
export async function verifyRollback(client: pg.ClientBase, schema: string, applied: readonly AppliedRow[], migrations: readonly Migration[], checks: readonly Check[]): Promise<Rollback | undefined> {
  const build = migrations.length;
  const prefixSha256 = digest(applied.slice(0, build));
  if (prefixSha256 !== digest(migrations)) return;
  const { rows } = await client.query(
    `SELECT rollback_evidence AS evidence FROM ${schema}.schema_migrations WHERE version > $1 ORDER BY version`, [build]);
  if (rows.length !== applied.length - build) return;
  const required = new Set(checks.map(c => `${c.table}.${c.name}`));
  let verifiedLedgerSha256: string | undefined;
  for (const [i, { evidence }] of rows.entries()) {
    if (typeof evidence !== "string") return;
    let record;
    try { record = JSON.parse(evidence); } catch { return; }
    if (!Array.isArray(record?.checks) || !record.checks.every((key: unknown) => typeof key === "string" && /^[a-z_]\w*\.[a-z_]\w*$/.test(key))) return;
    if (evidence !== encode(digest(applied.slice(0, build + i + 1)), record.checks)) return;
    verifiedLedgerSha256 = record.ledgerSha256;
    for (const key of record.checks) required.add(key);
  }
  if (!verifiedLedgerSha256) return;
  // pendingValidations cannot distinguish a missing constraint from a validated one.
  const validated = await client.query(
    `SELECT t.relname || '.' || c.conname AS key FROM pg_catalog.pg_constraint c
       JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = $1 AND c.convalidated AND c.contype IN ('c', 'f')`, [schema]);
  for (const { key } of validated.rows) required.delete(key);
  if (required.size) return;
  return { formatVersion: 1, compatible: true, prefixSha256, verifiedLedgerSha256 };
}
