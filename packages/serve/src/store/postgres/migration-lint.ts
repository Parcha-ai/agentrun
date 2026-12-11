// Which statements of a Postgres migration a runner of an earlier build cannot run beside (migrate.ts RUNNERS_BREAKING):
// a migration past LAST_UNMARKED with any of them carries the header, or the migration lint (its test) fails. The rule
// is the deploy order's: the server migrates first, under runners of the earlier release that keep running; a schema
// change those runners' statements no longer fit (a table or column they read gone or renamed, a type they write changed,
// a column they never write made NOT NULL) fails their runs. Such a change lands in two releases: the additive half first,
// and the destructive cleanup one release later, marked, which raises the runner floor.
//
// The migration policy also checks explicit constraint additions, and those an ALTER TABLE makes in a dollar-quoted body
// (a DO block that finds the constraint first). Other procedural statements and dynamic SQL need review.

/** One statement of a migration an earlier build's runner cannot run beside, and why. */
export interface BreakingStatement {
  readonly why: string;
  /** The statement, its comments and string literals cut, on one line. */
  readonly statement: string;
}

export interface Statement {
  readonly words: string[];
  readonly batched: boolean;
  /** The text of each dollar-quoted body in it (a DO block's or a function's), which `words` reads as one string. */
  readonly bodies: string[];
}

// Keep quoted identifiers as single tokens. Neither their punctuation nor anything in a string or
// procedural body can end a statement, supply a keyword or mark an update as batched.
export function statements(sql: string): Statement[] {
  const found: Statement[] = [];
  let words: string[] = [];
  let bodies: string[] = [];
  let batched = false;
  function finish() {
    if (words.length) found.push({ words, batched, bodies });
    words = [];
    bodies = [];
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
      bodies.push(sql.slice(token.lastIndex, end < 0 ? sql.length : end));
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
];

export const identifier = (word: string) => word?.startsWith('"') ? word.slice(1, -1).replaceAll('""', '"') : word;

// Skip schema qualification and ONLY. Keep the next token for ALTER's first action.
export function relation(words: string[], start: number) {
  let i = start;
  if (words[i] === "only") i++;
  const paren = words[i] === "(";
  if (paren) i++;
  const qualified = words[i + 1] === ".";
  while (words[i + 1] === ".") i += 2;
  const table = identifier(words[i++]);
  if (paren) i++;
  if (words[i] === "*") i++;
  return { table, qualified, next: i };
}

// Split actions or column declarations only at their own depth. Hide expression contents (including
// casts, collations, CHECK predicates and default values) from the column and constraint checks.
export function clauses(words: string[], start: number): string[][] {
  const result: string[][] = [[]];
  let depth = 0;
  for (const word of words.slice(start)) {
    if (word === ")" && !depth) break;
    if (word === ")" || word === "]") depth--;
    else if (!depth && word === ",") result.push([]);
    else if (!depth) result.at(-1)!.push(word);
    if (word === "(" || word === "[") depth++;
  }
  return result;
}

export function alterTable(words: string[]) {
  const { table, next, qualified } = relation(words, words[2] === "if" ? 4 : 2);
  return { table, qualified, actions: clauses(words, next) };
}

// Check each action independently. A DEFAULT in another action or inside a CHECK does not
// supply a value for the new column. A column's own PRIMARY KEY implies NOT NULL.
function requiredColumn(words: string[]): boolean {
  if (words[0] !== "alter" || words[1] !== "table") return false;
  return alterTable(words).actions.some((action) => {
    if (action[0] !== "add" || ["constraint", "primary", "unique", "check", "foreign", "exclude"].includes(action[1])) return false;
    const required = action.some((w, i) => (w === "not" && action[i + 1] === "null") || (w === "primary" && action[i + 1] === "key"));
    const supplied = action.some((w, i) => (w === "default" && action[i - 1] !== "set") ||
      (w === "generated" && ["always", "by"].includes(action[i + 1])));
    return required && !supplied;
  });
}

/** The statements of `sql` an earlier build's runner cannot run beside (BREAKING), in their order. */
export function breakingStatements(sql: string): BreakingStatement[] {
  return statements(sql).flatMap(breakingIn);
}

export function breakingIn({ words }: Statement): BreakingStatement[] {
  const statement = words.join(" ");
  const upper = words.map((word) => word.startsWith('"') ? '"identifier"' : word.toUpperCase()).join(" ");
  const found = BREAKING.filter((kind) => kind.test(upper)).map(({ why }) => ({ why, statement }));
  if (requiredColumn(words.map((w) => w.toLowerCase()))) {
    found.push({ why: "adds a NOT NULL column with no default, which an earlier runner's inserts leave out", statement });
  }
  return found;
}
