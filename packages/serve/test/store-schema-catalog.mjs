const tokensOf = (sql) => sql.match(/'(?:''|[^'])*'|"(?:""|[^"])*"|--[^\n]*|\/\*[\s\S]*?\*\/|[a-z_][a-z_0-9$]*|\d+(?:\.\d+)?|::|->>|->|<>|!=|<=|>=|\|\||[^\s]/gi) ?? [];
const tokens = (sql) => tokensOf(sql).filter((token) => !token.startsWith("--") && !token.startsWith("/*"));

function parenEnd(words, start) {
  let depth = 0;
  for (let i = start; i < words.length; i++) {
    if (words[i] === "(") depth++;
    if (words[i] === ")" && --depth === 0) return i;
  }
  throw new Error(`Unclosed expression: ${words.slice(start).join(" ")}`);
}

function commaSeparated(words) {
  const pieces = [];
  let start = 0;
  for (let i = 0; i < words.length; i++) {
    if (words[i] === "(") i = parenEnd(words, i);
    else if (words[i] === ",") {
      pieces.push(words.slice(start, i));
      start = i + 1;
    }
  }
  return [...pieces, words.slice(start)];
}

function operatorIndex(words, operator) {
  for (let i = 0; i < words.length; i++) {
    if (words[i] === "(") i = parenEnd(words, i);
    else if (words[i].toLowerCase() === operator) return i;
  }
  return -1;
}
const identifier = (word) => word.startsWith('"') ? word.slice(1, -1).replaceAll('""', '"') : word;
const ordered = (rows) => rows.sort((a, b) => {
  const left = JSON.stringify(a);
  const right = JSON.stringify(b);
  return left < right ? -1 : left > right ? 1 : 0;
});
const tableOf = () => ({ columns: {}, primaryKey: [], unique: [], foreignKeys: [], checks: [], indexes: {}, triggers: [] });

function indexOf(sql, unique) {
  const words = tokens(sql);
  const open = words.indexOf("(");
  const close = parenEnd(words, open);
  const tail = words.slice(close + 1);
  const where = operatorIndex(tail, "where");
  return { keys: commaSeparated(words.slice(open + 1, close)).map((key) => key.join(" ")), unique, predicate: where < 0 ? null : tail.slice(where + 1).join(" ") };
}

async function sqliteCatalog(db) {
  const schema = await db.all("SELECT name, tbl_name, type, sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY name");
  const objects = Object.fromEntries(schema.map((row) => [row.name, row]));
  const tables = {};
  for (const { name, sql } of schema.filter((row) => row.type === "table")) {
    const table = tables[name] = tableOf();
    const words = tokens(sql);
    const start = words.indexOf("(");
    const declarations = commaSeparated(words.slice(start + 1, parenEnd(words, start)));
    const definitions = Object.fromEntries(declarations.map((part) => [identifier(part[0]), part]));
    const columns = await db.all("SELECT * FROM pragma_table_xinfo(?) ORDER BY name", name);
    table.primaryKey = columns.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk).map((column) => column.name);
    for (const column of columns) {
      const definition = definitions[column.name];
      const collation = operatorIndex(definition, "collate");
      table.columns[column.name] = {
        type: column.type.toLowerCase(), nullable: !column.notnull,
        default: operatorIndex(definition, "autoincrement") < 0 ? column.dflt_value : "auto-increment",
        collation: collation < 0 ? null : identifier(definition[collation + 1]),
      };
    }
    for (const declaration of declarations) {
      for (let i = 0; i < declaration.length; i++) {
        if (declaration[i] === "(") i = parenEnd(declaration, i);
        else if (declaration[i].toLowerCase() === "check") {
          const close = parenEnd(declaration, i + 1);
          table.checks.push(declaration.slice(i + 2, close).join(" "));
          i = close;
        }
      }
    }
    const foreignKeys = new Map();
    for (const row of await db.all("SELECT * FROM pragma_foreign_key_list(?) ORDER BY id, seq", name)) {
      if (!foreignKeys.has(row.id)) foreignKeys.set(row.id, { columns: [], table: row.table, references: [], onUpdate: row.on_update, onDelete: row.on_delete });
      const key = foreignKeys.get(row.id);
      key.columns.push(row.from);
      key.references.push(row.to);
    }
    table.foreignKeys = [...foreignKeys.values()];
    for (const index of await db.all("SELECT * FROM pragma_index_list(?) ORDER BY name", name)) {
      if (index.origin === "u") table.unique.push((await db.all("SELECT name FROM pragma_index_info(?) ORDER BY seqno", index.name)).map((row) => row.name));
      if (index.origin === "c") table.indexes[index.name] = indexOf(objects[index.name].sql, !!index.unique);
    }
    table.triggers = schema.filter((row) => row.type === "trigger" && row.tbl_name === name).map((row) => row.name);
  }
  return tables;
}

const FK_ACTIONS = { a: "NO ACTION", r: "RESTRICT", c: "CASCADE", n: "SET NULL", d: "SET DEFAULT" };

async function postgresCatalog(db) {
  const tables = {};
  for (const { name } of await db.all(`SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p') ORDER BY c.relname COLLATE "C"`)) tables[name] = tableOf();
  for (const row of await db.all(`SELECT c.relname AS tab, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
    NOT a.attnotnull AS nullable, pg_get_expr(d.adbin, d.adrelid) AS default, a.attidentity AS identity, co.collname AS collation
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum LEFT JOIN pg_collation co ON co.oid = a.attcollation
    WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
    ORDER BY c.relname COLLATE "C", a.attname COLLATE "C"`)) {
    const defaultValue = { a: "generated always as identity", d: "generated by default as identity" }[row.identity] ?? row.default;
    tables[row.tab].columns[row.name] = { type: row.type, nullable: row.nullable, default: defaultValue, collation: row.collation };
  }
  for (const row of await db.all(`SELECT c.relname AS tab, k.contype AS kind,
    ARRAY(SELECT a.attname::text FROM unnest(k.conkey) WITH ORDINALITY keys(attnum, seq)
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = keys.attnum ORDER BY keys.seq) AS columns,
    f.relname AS target,
    ARRAY(SELECT a.attname::text FROM unnest(k.confkey) WITH ORDINALITY keys(attnum, seq)
      JOIN pg_attribute a ON a.attrelid = f.oid AND a.attnum = keys.attnum ORDER BY keys.seq) AS references,
    k.confupdtype AS update, k.confdeltype AS delete, pg_get_expr(k.conbin, k.conrelid) AS check
    FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_class f ON f.oid = k.confrelid WHERE n.nspname = current_schema() AND k.contype IN ('p', 'u', 'f', 'c')`)) {
    const table = tables[row.tab];
    if (row.kind === "p") table.primaryKey = row.columns;
    if (row.kind === "u") table.unique.push(row.columns);
    if (row.kind === "f") table.foreignKeys.push({ columns: row.columns, table: row.target, references: row.references, onUpdate: FK_ACTIONS[row.update], onDelete: FK_ACTIONS[row.delete] });
    if (row.kind === "c") table.checks.push(row.check);
  }
  for (const row of await db.all(`SELECT t.relname AS tab, ix.relname AS name, i.indisunique AS unique, pg_get_indexdef(ix.oid) AS sql
    FROM pg_index i JOIN pg_class t ON t.oid = i.indrelid JOIN pg_class ix ON ix.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = current_schema()
    AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = t.oid AND k.conindid = ix.oid AND k.contype IN ('p', 'u'))
    ORDER BY ix.relname COLLATE "C"`)) {
    tables[row.tab].indexes[row.name] = indexOf(row.sql, row.unique);
  }
  for (const row of await db.all(`SELECT t.relname AS tab, g.tgname AS name FROM pg_trigger g JOIN pg_class t ON t.oid = g.tgrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = current_schema() AND NOT g.tgisinternal ORDER BY g.tgname COLLATE "C"`)) {
    tables[row.tab].triggers.push(row.name);
  }
  return tables;
}

export async function readCatalog(db) {
  const tables = await (db.kind === "postgres" ? postgresCatalog(db) : sqliteCatalog(db));
  for (const table of Object.values(tables)) {
    ordered(table.unique);
    ordered(table.foreignKeys);
    ordered(table.checks);
  }
  return tables;
}

export { tokens, parenEnd, ordered };
