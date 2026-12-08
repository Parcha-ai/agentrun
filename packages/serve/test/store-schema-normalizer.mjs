import { ordered, parenEnd, tokens } from "./store-schema-catalog.mjs";

const DIALECT_NORMALIZATIONS = {
  // SQLite INTEGER and Postgres BIGINT hold the same 64-bit store values.
  integer: { sqlite: "integer", postgres: "bigint", type: "int64" },
  // PostgreSQL INTEGER has a narrower range than SQLite INTEGER.
  int32: { postgres: "integer", type: "int32" },
  // SQLite REAL and PostgreSQL DOUBLE PRECISION both use binary64.
  real: { sqlite: "real", postgres: "double precision", type: "float64" },
  // The binary container has a different spelling in each engine.
  bytes: { sqlite: "blob", postgres: "bytea", type: "bytes" },
  // These are the stores' bytewise text collations. Keep the PostgreSQL database default distinct.
  collation: { sqlite: [null, "BINARY"], postgres: ["C"], type: "binary" },
  // These casts are added to same-typed literal constants by PostgreSQL's catalog deparser.
  literalCasts: new Map([["text", /^'/], ["bigint", /^\d+$/]]),
  // PostgreSQL represents IN on constants as a scalar comparison with an array of those constants.
  membership: /^([a-z_][a-z_0-9]*) = any \( array \[ (.+) \] \)$/,
  // PostgreSQL spells a literal BETWEEN range as the same inclusive lower and upper comparisons.
  between: /^([a-z_][a-z_0-9]*) between (\d+) and (\d+)$/,
  // The two JSON tests both reject malformed input. Null allowance is normalized separately below.
  pgJsonCheck: /^([a-z_][a-z_0-9]*) :: json is not null$/,
  // The shared expression indexes use these root-level JSON string properties as keys.
  pgJsonKey: /^([a-z_][a-z_0-9]*) :: json ->> '([a-z_][a-z_0-9]*)'$/,
  // A PostgreSQL serial column uses its owned sequence; SQLite spells the same auto-assignment AUTOINCREMENT.
  serial: (table, column) => `nextval('${table}_${column}_seq'::regclass)`,
};

const unwrapped = (words) => {
  while (words[0] === "(" && parenEnd(words, 0) === words.length - 1) words = words.slice(1, -1);
  return words;
};

function sqlTokens(sql) {
  const words = tokens(sql).map((word) => /^['"]/.test(word) ? word : word.toLowerCase());
  // pg_get_expr wraps cast operands in parentheses. A single token grouping has no effect on the cast.
  for (let i = 0; i < words.length; i++) {
    const followsName = /^([a-z_][a-z_0-9]*|".*")$/.test(words[i - 1] ?? "");
    if (!followsName && words[i] === "(" && /^(?:[a-z_][a-z_0-9]*|\d+)$/.test(words[i + 1]) && words[i + 2] === ")" && words[i + 3] === "::") {
      words.splice(i, 3, words[i + 1]);
    }
    if (words[i + 1] === "::" && DIALECT_NORMALIZATIONS.literalCasts.get(words[i + 2])?.test(words[i])) words.splice(i + 1, 2);
  }
  return words;
}

function splitBoolean(words, operator) {
  const parts = [];
  let start = 0;
  for (let i = 0; i < words.length; i++) {
    if (words[i] === "(") i = parenEnd(words, i);
    else if (words[i] === operator) {
      parts.push(words.slice(start, i));
      start = i + 1;
    }
  }
  return [...parts, words.slice(start)];
}

function expression(words, required) {
  words = unwrapped(words);
  const sql = words.join(" ");
  if (DIALECT_NORMALIZATIONS.between.test(sql)) return sql.replace(DIALECT_NORMALIZATIONS.between, "( $1 >= $2 and $1 <= $3 )");
  for (const operator of ["or", "and"]) {
    const parts = splitBoolean(words, operator);
    if (parts.length <= 1) continue;
    const normalized = parts.map((part) => expression(part, required));
    // A NOT NULL column already rejects NULL, regardless of an explicit branch in a JSON check.
    if (operator === "or" && normalized.length === 2) {
      const col = /^([a-z_][a-z_0-9]*) is null$/.exec(normalized[0])?.[1];
      if (required.has(col) && normalized[1] === `json_valid ( ${col} )`) return normalized[1];
    }
    return `( ${normalized.join(` ${operator} `)} )`;
  }
  return sql
    .replace(DIALECT_NORMALIZATIONS.membership, "$1 in ( $2 )")
    .replace(DIALECT_NORMALIZATIONS.pgJsonCheck, "json_valid ( $1 )")
    .replace(DIALECT_NORMALIZATIONS.pgJsonKey, "json_extract ( $1 , '$.$2' )");
}

export function normalizeCatalog(tables, dialect) {
  const normalized = structuredClone(tables);
  for (const [name, table] of Object.entries(normalized)) {
    for (const [key, column] of Object.entries(table.columns)) {
      // A single SQLite INTEGER PRIMARY KEY aliases the rowid, which cannot be stored as NULL.
      if (dialect === "sqlite" && column.type === "integer" && table.primaryKey.length === 1 && table.primaryKey[0] === key) column.nullable = false;
      for (const rule of [DIALECT_NORMALIZATIONS.integer, DIALECT_NORMALIZATIONS.int32, DIALECT_NORMALIZATIONS.real, DIALECT_NORMALIZATIONS.bytes]) {
        if (column.type === rule[dialect]) column.type = rule.type;
      }
      if (column.type === "text" && DIALECT_NORMALIZATIONS.collation[dialect].includes(column.collation)) column.collation = DIALECT_NORMALIZATIONS.collation.type;
      if (column.default === DIALECT_NORMALIZATIONS.serial(name, key)) column.default = "auto-increment";
      else if (column.default !== null && column.default !== "auto-increment") column.default = sqlTokens(column.default).join(" ");
    }
    // SQLite's REFERENCES table syntax omits the target column when it references that table's primary key.
    for (const key of table.foreignKeys) key.references = key.references.map((column, index) => column ?? tables[key.table].primaryKey[index]);
    ordered(table.foreignKeys);
    const required = new Set(Object.entries(table.columns).filter(([, column]) => !column.nullable).map(([key]) => key));
    const normalize = (sql) => expression(sqlTokens(sql), required);
    table.checks = ordered(table.checks.map(normalize));
    for (const index of Object.values(table.indexes)) {
      index.keys = index.keys.map(normalize);
      if (index.predicate !== null) index.predicate = normalize(index.predicate);
    }
  }
  return normalized;
}
