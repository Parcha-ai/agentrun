// Which statements of a Postgres migration a runner of an earlier build cannot run beside (migrate.ts RUNNERS_BREAKING):
// a migration past LAST_UNMARKED with any of them carries the header, or the migration lint (its test) fails. The rule
// is the deploy order's: the server migrates first, under runners of the earlier release that keep running; a schema
// change those runners' statements no longer fit (a table or column they read gone or renamed, a type they write changed,
// a column they never write made NOT NULL) fails their runs. Such a change lands in two releases: the additive half first,
// and the destructive cleanup one release later, marked, which raises the runner floor.
//
// The migration policy also checks explicit constraint additions. Procedural bodies and dynamic SQL need review.

/** One statement of a migration an earlier build's runner cannot run beside, and why. */
export interface BreakingStatement {
  readonly why: string;
  /** The statement, its comments and string literals cut, on one line. */
  readonly statement: string;
}

export interface Statement {
  readonly words: string[];
  readonly batched: boolean;
}

// Keep quoted identifiers as single tokens. Neither their punctuation nor anything in a string or
// procedural body can end a statement, supply a keyword or mark an update as batched.
export function statements(sql: string): Statement[] {
  const found: Statement[] = [];
  let words: string[] = [];
  let batched = false;
  function finish() {
    if (words.length) found.push({ words, batched });
    words = [];
    batched = false;
  }
  const token = /\s+|--[^\r\n]*|\/\*|\$(?:[a-z_]\w*)?\$|"(?:[^"]|"")*"|e'(?:\\[\s\S]|''|[^'\\])*'|'(?:''|[^'])*'|[a-z_\u0080-\uffff][\w$\u0080-\uffff]*|\d+|./giy;
  for (let match; (match = token.exec(sql)); ) {
    const word = match[0];
    if (/^\s/.test(word)) continue;
    if (word === ";") finish();
    else if (word.startsWith("--")) {
      if (!words.length && word.trimEnd() === "-- backfill: batched") batched = true;
    } else if (word === "/*") {
      let depth = 1;
      const delimiter = /\/\*|\*\//g;
      delimiter.lastIndex = token.lastIndex;
      while (depth) {
        const next = delimiter.exec(sql);
        if (!next) {
          token.lastIndex = sql.length;
          break;
        }
        depth += next[0] === "/*" ? 1 : -1;
      }
      if (!depth) token.lastIndex = delimiter.lastIndex;
    } else if (word.startsWith("$") && word.length > 1) {
      const end = sql.indexOf(word, token.lastIndex);
      token.lastIndex = end < 0 ? sql.length : end + word.length;
      words.push("''");
    } else if (word.endsWith("'")) words.push("''");
    else words.push(word);
  }
  finish();
  return found;
}

/** Each kind of statement an earlier build's runner cannot run beside: tested on one statement, upper-cased, with its
 *  whitespace on one line. */
const BREAKING: readonly { readonly why: string; readonly test: (statement: string) => boolean }[] = [
  // DROP TABLE, DROP COLUMN, DROP INDEX (an ON CONFLICT of an earlier runner may name it), DROP CONSTRAINT (a unique one
  // too), DROP DEFAULT (an earlier runner's insert may leave the column out). DROP NOT NULL only loosens, and a trigger
  // is the database's own work, which no runner's statement names.
  { why: "drops what an earlier runner may read or write", test: (s) => /\bDROP\b/.test(s.replace(/\bDROP\s+NOT\s+NULL\b|^DROP\s+TRIGGER\b/g, "")) },
  { why: "renames what an earlier runner names", test: (s) => /\bRENAME\b/.test(s) },
  { why: "changes a column's type", test: (s) => /\bALTER\s+(?:COLUMN\s+)?(?:"[^"]+"|\w+)\s+(?:SET\s+DATA\s+)?TYPE\b/.test(s) },
  { why: "makes a column NOT NULL that an earlier runner may leave empty", test: (s) => /\bSET\s+NOT\s+NULL\b/.test(s) },
  // A primary key makes each of its columns NOT NULL, and is unique besides.
  { why: "adds a primary key, which makes its columns NOT NULL", test: (s) => /^ALTER\s+TABLE\b/.test(s) && /\bADD\s+(?:CONSTRAINT\s+(?:"[^"]+"|\w+)\s+)?PRIMARY\s+KEY\b/.test(s) },
  {
    why: "adds a NOT NULL column with no default, which an earlier runner's inserts leave out",
    // A column's own PRIMARY KEY makes it NOT NULL as well.
    test: (s) => /^ALTER\s+TABLE\b/.test(s) && addedColumns(s).map(outerWords).map((column) => column.replace(/\bSET\s+DEFAULT\b/g, "")).some((column) => (/\bNOT\s+NULL\b/.test(column) || /\bPRIMARY\s+KEY\b/.test(column)) && !/\bDEFAULT\b/.test(column) && !/\bGENERATED\b/.test(column)),
  },
];

/** `clause` with everything inside its parentheses removed, at any depth: a CHECK's `x IS NOT NULL`, however nested, is
 *  no NOT NULL of the column's own. */
function outerWords(clause: string): string {
  let out = "";
  let depth = 0;
  for (const c of clause) {
    if (c === "(") depth += 1;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0) out += c;
  }
  return out;
}

/** Each ADD COLUMN clause of an ALTER TABLE statement, up to the next top-level comma. */
function addedColumns(statement: string): string[] {
  const clauses: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i <= statement.length; i++) {
    const c = statement[i];
    if (c === "(") depth += 1;
    else if (c === ")") depth -= 1;
    else if ((c === "," && depth === 0) || i === statement.length) {
      clauses.push(statement.slice(start, i));
      start = i + 1;
    }
  }
  return clauses.filter((clause) => /\bADD\s+COLUMN\b/.test(clause) || /^\s*ADD\s+(?!CONSTRAINT\b|PRIMARY\b|UNIQUE\b|CHECK\b|FOREIGN\b|EXCLUDE\b)/.test(clause.replace(/^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?\S+\s*/, "")));
}

/** The statements of `sql` an earlier build's runner cannot run beside (BREAKING), in their order. */
export function breakingStatements(sql: string): BreakingStatement[] {
  return statements(sql).flatMap(breakingIn);
}

export function breakingIn({ words }: Statement): BreakingStatement[] {
  const statement = words.join(" ");
  const upper = words.map((word) => word.startsWith('"') ? '"identifier"' : word.toUpperCase()).join(" ");
  return BREAKING.filter((kind) => kind.test(upper)).map(({ why }) => ({ why, statement }));
}
