// The most connections the test database held at once in a run of scripts/test-pg.mjs, and which files held them: files
// that fit under the database's limit one by one can meet "too many clients" side by side, and the log then names only the
// test that asked last. A store's connections carry its schema in their name, and the schema its file's tag (store-target.mjs).
import { createHash } from "node:crypto";
import { basename } from "node:path";
import pg from "pg";

/** How often the connections are counted, in ms. */
const EVERY_MS = 250;

/** A test file's tag, as store-target.mjs puts it in the names of the file's schemas. */
export const tagOf = (file) => createHash("sha256").update(basename(file)).digest("hex").slice(0, 10);

/** The connections by file, most first: `rows` are { name, n }, a connection's name and how many carry it. Those of no file in `files` are "other". */
export function byFile(rows, files) {
  const names = new Map(files.map((file) => [tagOf(file), basename(file, ".test.mjs")]));
  const counts = new Map();
  for (const { name, n } of rows) {
    const file = names.get(/:t_([0-9a-f]{10})_/.exec(name ?? "")?.[1]) ?? "other";
    counts.set(file, (counts.get(file) ?? 0) + n);
  }
  return [...counts].sort((a, b) => b[1] - a[1]);
}

/** What the connections are, most first, to tell many stores at once from stores left open: how many are idle, how many
 *  schemas they belong to, and what they are for (a name's part before its schema). `rows`: { name, n, idle }. */
export function kindsOf(rows) {
  const kinds = new Map(), schemas = new Set();
  for (const { name, n } of rows) {
    const [kind, schema] = (name || "unnamed").split(":");
    if (schema) schemas.add(schema);
    kinds.set(kind, (kinds.get(kind) ?? 0) + n);
  }
  const idle = rows.reduce((sum, row) => sum + row.idle, 0);
  return `${idle} idle, ${schemas.size} schemas, ${[...kinds].sort((a, b) => b[1] - a[1]).map(([kind, n]) => `${kind} ${n}`).join(", ") || "none"}`;
}

/** Counts the connections to the database at `url` until the answered function is called, which resolves to a line for the
 *  log. The count is a help for reading a run: where it cannot be taken it says so, and never fails the run. */
export async function countConnections(url, files) {
  const client = new pg.Client({ connectionString: url, application_name: "agentrun-test-peak" });
  let failed, going, limit, peak = { total: 0, files: [], rows: [] };
  const most = new Map();
  client.on("error", (error) => { failed ??= error; });
  const count = async () => {
    const { rows } = await client.query("SELECT application_name AS name, count(*)::int AS n, count(*) FILTER (WHERE state = 'idle')::int AS idle FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid() GROUP BY 1");
    const held = byFile(rows, files), total = held.reduce((sum, [, n]) => sum + n, 0);
    for (const [file, n] of held) most.set(file, Math.max(n, most.get(file) ?? 0));
    if (total > peak.total) peak = { total, files: held, rows };
  };
  try {
    await client.connect();
    limit = (await client.query("SHOW max_connections")).rows[0].max_connections;
  } catch (error) { failed ??= error; }
  const timer = setInterval(() => {
    if (failed || going) return;
    going = count().catch((error) => { failed ??= error; }).finally(() => { going = undefined; });
  }, EVERY_MS);
  return async () => {
    clearInterval(timer);
    await going;
    await client.end().catch(() => undefined);
    const list = (held) => held.map(([file, n]) => `${file} ${n}`).join(", ") || "none";
    if (limit === undefined) return `test-pg: the connections were not counted: ${failed?.message}`;
    const top = [...most].sort((a, b) => b[1] - a[1]).slice(0, 8);
    return `test-pg: most connections at once: ${peak.total} of ${limit} (${list(peak.files)}; ${kindsOf(peak.rows)}); most of one file: ${list(top)}${failed ? `; counted until: ${failed.message}` : ""}`;
  };
}
