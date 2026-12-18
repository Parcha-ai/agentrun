// Statements a runner of an earlier build cannot run beside. From 0045 on, only reviewed contract steps may retire unused objects:
// the previous release keeps running on the schema a migration leaves. Only 0023 through 0044 could use a
// -- runners: breaking header to raise the runner floor.
//
// The migration policy also checks explicit constraint additions, and those an ALTER TABLE makes in a procedural body (a
// DO block that finds the constraint first). A body's other statements, and SQL it puts together, need review.

/** One statement of a migration an earlier build's runner cannot run beside, and why. */
export interface BreakingStatement {
  readonly why: string;
  /** The statement, its comments and string literals cut, on one line. */
  readonly statement: string;
}

export interface Statement {
  readonly words: string[];
  readonly batched: boolean;
  /** The text of each string literal in it, dollar-quoted or not, which `words` reads as ''. */
  readonly strings: string[];
}

// Keep quoted identifiers as single tokens. Neither their punctuation nor anything in a string or
// procedural body can end a statement, supply a keyword or mark an update as batched.
export function statements(sql: string): Statement[] {
  const found: Statement[] = [];
  let words: string[] = [];
  let strings: string[] = [];
  let batched = false;
  function finish() {
    if (words.length) found.push({ words, batched, strings });
    words = [];
    strings = [];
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
      strings.push(sql.slice(token.lastIndex, end < 0 ? sql.length : end));
      token.lastIndex = end < 0 ? sql.length : end + word.length;
      words.push("''");
    } else if (word.endsWith("'")) {
      // An escape of E'' other than a quote's is whitespace to the rules (\n, \t) or nothing they read.
      strings.push(/^e/i.test(word) ? word.slice(2, -1).replace(/\\([\s\S])|''/g, (_, c) => !c || c === "'" ? "'" : " ") : word.slice(1, -1).replaceAll("''", "'"));
      words.push("''");
    } else words.push(word);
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
  { why: "moves what an earlier runner names to another schema", test: (s) => /\bSET\s+SCHEMA\b/.test(s) },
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
export function clauses(words: string[], start: number, expressions = false): string[][] {
  const result: string[][] = [[]];
  let depth = 0;
  for (const word of words.slice(start)) {
    if (word === ")" && !depth) {
      // A table declaration ends here. An ALTER action has no enclosing parentheses.
      if (expressions) result.at(-1)!.push(word);
      break;
    }
    if (expressions && depth) result.at(-1)!.push(word);
    if (word === ")" || word === "]") depth--;
    else if (!depth && word === ",") result.push([]);
    else if (!depth) result.at(-1)!.push(word);
    if (word === "(" || word === "[") depth++;
  }
  return result;
}

export function alterTable(words: string[]) {
  const { table, next, qualified } = relation(words, words[2] === "if" ? 4 : 2);
  return { table, qualified, next, actions: clauses(words, next) };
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
