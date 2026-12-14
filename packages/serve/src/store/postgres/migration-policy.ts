import { createHash } from "node:crypto";
import { concurrentIndex } from "./migration-index.js";
import { alterTable, breakingIn, clauses, identifier, relation, statements, type Statement } from "./migration-lint.js";

const remedy = {
  RUNNER_BREAKING: "Make the change additive or mark it with -- runners: breaking.",
  RUNNERS_MARKER: "Remove -- runners: breaking. From 0045 on, every migration must work with the previous release (CONTRIBUTING.md).",
  CONSTRAINT_VALIDATION: "Add a named CHECK or FOREIGN KEY NOT VALID on the unqualified table, register the table and constraint in VALIDATED_AT_OPEN for validation after commit, and confirm in review that the previous release's writes satisfy it.",
  EXISTING_UNIQUE: "Review earlier writes and use a standalone unique index built concurrently. Leave constraint attachment for a separate change.",
  TEXT_COLLATION: 'Declare each scalar TEXT column with COLLATE "C".',
  UNBOUNDED_UPDATE: "Use a resumable backfill at server open like backfillNativeCommandOwners, or a marked single batch of at most 1000 primary keys.",
  UNSAFE_DEFAULT: "Add a nullable column or use a constant default. A volatile default, identity or stored expression can rewrite the table.",
  BLOCKING_INDEX: "Use a standalone concurrent index build with -- transaction: none.",
  TRANSACTION_CONTROL: "Leave transaction boundaries to the migration runner. Each file commits with its ledger row.",
  CONCURRENT_INDEX: "Use -- transaction: none on a file containing only CREATE [UNIQUE] INDEX CONCURRENTLY IF NOT EXISTS with simple column names.",
};
const additive = "Make the change additive. The previous release keeps running on this schema, so split the change across releases (CONTRIBUTING.md).";
type Rule = keyof typeof remedy;
type Check = { readonly table: string; readonly name: string };

// Published SQL must still run on fresh and skipped-version opens. These exceptions never extend
// to another rule, version, companion preflight or edit of the named file.
const published: readonly [number, string, ...Rule[]][] = [
  // 0001:60–63 Initial indexes on an empty table.
  [1, "2366e3fb5c94b31ecb8f412eb2bbe361cbd62a8e97cbc447ee0ff6a0ef7a288e", "BLOCKING_INDEX", "EXISTING_UNIQUE"],
  // 0002: Published indexes in external_agents.
  [2, "ce0220e6030da257db3ed541f4fff126e769af14eafb9775d5d396231bbb6a63", "BLOCKING_INDEX", "EXISTING_UNIQUE"],
  // 0003: Published indexes in commands_one_answer.
  [3, "3d113001529ecfa72ae1d2ed7fde4c12ba5aeb8c2b67c520ae07acf9232ffc35", "BLOCKING_INDEX", "EXISTING_UNIQUE"],
  // 0004:9 Released outcome set includes cancellation.
  [4, "426ae111a6a024c9f15dc1ba31ca152ffffbc19cf3fa5bf81e31eb92f59d6354", "CONSTRAINT_VALIDATION"],
  // 0005:9–12 Existing proposals start at round one, with a key per round.
  [5, "3e227ff940bb426adf1f8202e0a9515ee017cd642e92ca5770d05086dca4f107", "CONSTRAINT_VALIDATION", "EXISTING_UNIQUE"],
  // 0006: Published indexes in run_changes_channel_attempts.
  [6, "56408c1d2a33f8578963a733418caa5b44bd95267ce5ab68ed23ab461aade79c", "BLOCKING_INDEX"],
  // 0009:8 Nullable command answer starts empty.
  [9, "e0263518e38d7a1ab0326c682c2aaa5c650d0960732c35a8e323e4cda8c3bd87", "CONSTRAINT_VALIDATION"],
  // 0011:9 Nullable revision pin starts empty.
  [11, "efd07de248af267a4d436a7c52117d526b64310251a01e7c90ac9fe2dd8abd64", "CONSTRAINT_VALIDATION"],
  // 0012:3 Nullable revision pin starts empty.
  [12, "feae2b9fa225e9d17cd080e6854771c7b8ed9c48fe68c40041605e4b316d9d65", "CONSTRAINT_VALIDATION"],
  // 0013: Published indexes in native_command_owner.
  [13, "52f41cde3b8ef57a2c1589cb0a90fde7ff7ea1b900cdc91aca28569f3fa8b887", "BLOCKING_INDEX"],
  // 0014:5 Existing runs default to zero.
  [14, "2cdce94930f9d3877335056a06d0eaaec32db9fd3e1f2fb9d3ad7acaa87c8b4b", "CONSTRAINT_VALIDATION"],
  // 0015:4 Nullable labels start empty.
  [15, "5377399f07f4400859ebfecc92da120eaabfd88bc85c4685f86308728265722c", "CONSTRAINT_VALIDATION"],
  // 0017:11–22,77 Listing defaults, lookup indexes and repeatable status projection.
  [17, "2b76dab974b42c09b0d201d3cc9cfa9af508e9ea6e69bdc396dece75dfe81b80", "CONSTRAINT_VALIDATION", "BLOCKING_INDEX", "UNBOUNDED_UPDATE"],
  // 0019:18 Free-form refusal diagnostic, never a key.
  [19, "795fa95cbf4a900996b7c0eb759c14f779f3ccf363bb0bae08294b47ebd62a59", "TEXT_COLLATION"],
  // 0020:16 Free-form refusal diagnostic, never a key.
  [20, "bba86f350a904e8f7959f4ce2f42d597ef89666efa26f1adecbb4a0204bf8ccf", "TEXT_COLLATION"],
  // 0022: Published indexes in computer_intervals.
  [22, "9ad5ef331a554d5f2ffe4687e3de7306e2a0d3805a77b0dc0e811aae6169304c", "BLOCKING_INDEX"],
  // 0023:12 Existing intervals start at zero booked time.
  [23, "dc4164f278937b3c5115dca219f0a3784a2d7a14253b2d4bd838a20e64b65bac", "CONSTRAINT_VALIDATION"],
  // 0024: Published indexes in runner_capacity.
  [24, "3035c97e7576de5002d715babe89adb327b62816605c536faabb02bd0a2c11fe", "BLOCKING_INDEX"],
  // 0026:13 Restores disk from the recorded launch.
  [26, "7cb333804f3cf94f887e9cd3a91191908ca52c711ecc6072b78d0127abc88de8", "UNBOUNDED_UPDATE"],
  // 0027:7 Nullable census starts empty.
  [27, "1742184904133a5a2941eb6b40e5f58d576082732f723a2307f979196e8aba6e", "CONSTRAINT_VALIDATION"],
  // 0028: Published indexes in learning_ledger.
  [28, "c9bd9bbe9b3e2c705d02e14f97ad3dc26aa68aeb4c940f3da624207fb0c0d7f3", "BLOCKING_INDEX"],
  // 0030:38 Singleton flag defaults to zero.
  [30, "600c68f88548c73e7e2d5da564f1328171da63a32d2b02a60cae5afa9f2fe770", "CONSTRAINT_VALIDATION", "BLOCKING_INDEX"],
  // 0031:10 Existing ledgers start with an empty JSON array.
  [31, "975484a807a6d1f460180a3484afa0e034bdf6875b5cb328b6f8236c83168e4b", "CONSTRAINT_VALIDATION"],
  // 0032: Published indexes in learning_rows.
  [32, "c89b4a7ac555b149a43b6f3e35e0eaa13d10ebbf6376dcc36d34226035304e59", "BLOCKING_INDEX", "EXISTING_UNIQUE"],
  // 0033:13 Repeatable workspace lookup index.
  [33, "de024db4bd6f0ba89c6f5ece2c4ec645b360b57730898eb4a277abc5ef51e799", "BLOCKING_INDEX"],
  // 0034:20 Singleton flag defaults to zero.
  [34, "d3f8d721a55c941b405bc13aade8e042d823e9c6abca1bb2897e48ad7bdc68ac", "CONSTRAINT_VALIDATION"],
  // 0035:10 Nullable hook starts empty.
  [35, "c9b03f58b9e72e94b9708b17fca9e73070094715ee281e34fb60411ac0e692ba", "CONSTRAINT_VALIDATION"],
  // 0036: Published indexes in imported_templates_by_workspace.
  [36, "0cea782b721b903c2a0664ae854f773f89a1a2eb6d8fc5e53061dd26efe930e1", "BLOCKING_INDEX", "EXISTING_UNIQUE"],
  // 0043:19 Separator rewrite guarded by the companion preflight.
  [43, "3c5ef0431efabcc6ae7cc6a2fc9ae453102b9f1324d9cadc347e7a251061861c", "UNBOUNDED_UPDATE"],
  // 0045: Published indexes in computer_leases.
  [45, "2a5995fb99b264652e9883db005dd9c63bf3e5eeb8e8c3d0e275505864d63c0d", "BLOCKING_INDEX", "EXISTING_UNIQUE"],
];

const primaryKeys = new Map([
  ["runs", ["id"]],
  ["pi_metadata", ["run_id"]],
  ...["pi_record_ids", "pi_conversations", "pi_entries", "pi_tasks", "pi_submissions", "pi_documents"]
    .map((table): [string, string[]] => [table, ["run_id", "id"]]),
  ["pi_document_revisions", ["run_id", "document_id", "seq"]],
  ["pi_commit_writes", ["run_id", "seq", "kind", "id"]],
]);

// One deliberately narrow form. Match the whole statement, including the assignment, so a second
// update, another FROM source or a disjunction cannot enlarge the set selected by the LIMIT.
function bounded(words: string[], table: string, keys: string[]): boolean {
  const columns = keys.join(" , ");
  const prefix = `with batch as ( select ${columns} from ${table} order by ${columns} limit `;
  const join = keys.map((key) => `target . ${key} = batch . ${key}`).join(" and ");
  const limit = words[words.indexOf("limit") + 1];
  if (!/^[1-9]\d{0,3}$/.test(limit) || Number(limit) > 1000) return false;
  const start = `${prefix}${limit} ) update ${table} as target set `;
  const end = ` from batch where ${join}`;
  const sql = words.join(" ");
  return sql.startsWith(start) && sql.endsWith(end) &&
    /^[a-z_]\w* = (?:''|\d+|null|true|false)$/.test(sql.slice(start.length, -end.length));
}

function textWithoutC(clause: string[], type: number): boolean {
  if (identifier(clause[type]) === "pg_catalog" && clause[type + 1] === ".") type += 2;
  if (identifier(clause[type]) !== "text" || ["[", "array"].includes(clause[type + 1])) return false;
  return clause[type + 1] !== "collate" || clause[type + 2] !== '"C"';
}

// A CHECK or foreign key on an existing table needs no runner marker: it binds the previous release's writes as well, so
// review confirms that those writes already satisfy it. NOT VALID keeps the ALTER to the catalog, and validateChecks
// scans the rows after the migration's transaction commits.
function alter(action: string[], table: string, checks: readonly Check[], rules: Set<Rule>) {
  if (action[0] === "validate" && action[1] === "constraint") rules.add("CONSTRAINT_VALIDATION");
  if (action[0] === "alter") {
    let i = action[1] === "column" ? 3 : 2;
    if (action[i] === "set" && action[i + 1] === "data") i += 2;
    if (action[i] === "type" && textWithoutC(action, i + 1)) rules.add("TEXT_COLLATION");
  }
  if (action[0] !== "add") return;
  let column = action[1] === "column" ? 2 : 1;
  if (action[column] === "if") column += 3;
  if (textWithoutC(action, column + 1)) rules.add("TEXT_COLLATION");
  if (action.includes("unique") || action.includes("primary")) rules.add("EXISTING_UNIQUE");
  if (action.includes("exclude")) rules.add("BLOCKING_INDEX");
  if (!action.some((word) => ["check", "foreign", "references"].includes(word))) return;
  const registered = action[1] === "constraint" && ["check", "foreign"].includes(action[3]) &&
    checks.some((c) => c.table === table && c.name === identifier(action[2]));
  // Its options may follow NOT VALID (DEFERRABLE, INITIALLY DEFERRED).
  const unvalidated = action.some((word, i) => word === "not" && action[i + 1] === "valid");
  if (!registered || !unvalidated) rules.add("CONSTRAINT_VALIDATION");
}

const lower = (words: readonly string[]) => words.map((w) => w.startsWith('"') ? w : w.toLowerCase());

// Adding a column with a volatile default rewrites old rows. Accept a small set of known fast defaults.
// Keep expressions here so that wrapping a call in parentheses or a cast cannot hide it.
function unsafeDefault(action: string[]): boolean {
  if (action[0] !== "add" || ["constraint", "primary", "unique", "check", "foreign", "exclude"].includes(action[1])) return false;
  let column = action[1] === "column" ? 2 : 1;
  if (action[column] === "if") column += 3;
  if (/^(?:smallserial|serial|bigserial|serial[248])$/.test(action[column + 1])) return true;
  if (action.includes("generated") && (action.includes("identity") || action.includes("stored"))) return true;
  const defaults = action.flatMap((word, i) => word === "default" && action[i - 1] !== "set" ? [i] : []);
  if (!defaults.length) return false;
  if (defaults.length > 1) return true;
  // Consume a whole known expression. NOT starts a new constraint only as NOT NULL, never as NOT IN
  // or NOT BETWEEN. Every opening parenthesis must close before a constraint can follow the value.
  let i = defaults[0] + 1;
  let depth = 0;
  while (action[i] === "(") { depth++; i++; }
  const value = action[i++];
  if (value === "now" && action[i] === "(" && action[i + 1] === ")") i += 2;
  else if (value === "null") {
    if (action.some((w, j) => w === "not" && action[j + 1] === "null")) return true;
  } else if (!["''", "true", "false", "current_timestamp", "current_date"].includes(value)) {
    const number = value === "+" || value === "-" ? action[i++] : value;
    if (!/^\d+$/.test(number)) return true;
    if (action[i] === "." && /^\d+$/.test(action[i + 1])) i += 2;
  }
  while (i < action.length) {
    if (action[i] === ")" && depth) { depth--; i++; }
    else if (action[i] === ":" && action[i + 1] === ":" && ["text", "bigint", "integer", "boolean", "json", "jsonb"].includes(action[i + 2])) i += 3;
    else break;
  }
  if (depth || i === action.length) return depth !== 0;
  if (action[i] === "not") return action[i + 1] !== "null";
  return !["constraint", "null", "primary", "unique", "check", "references"].includes(action[i]);
}

// A leading declaration applies to one unqualified object. Review checks the release's actual reads and writes.
// Match the whole statement so a second action, a dependent drop or another object still fails.
function contracts(sql: string): Set<string> {
  const retired = new Set<string>();
  for (const line of sql.split("\n")) {
    const text = line.trim();
    if (!text) continue;
    if (!text.startsWith("--")) break;
    const match = /^-- contract: ([a-z_]\w*(?:\.[a-z_]\w*)?) unused since v?\d+\.\d+\.\d+(?:-[\w.-]+)?$/.exec(text);
    if (match) retired.add(match[1]);
  }
  return retired;
}

function retiredObject(words: string[], retired: Set<string>): boolean {
  if (!retired.size) return false;
  const sql = words.join(" ");
  const table = /^drop table (?:if exists )?([a-z_]\w*)$/.exec(sql) ??
    /^alter table ([a-z_]\w*) rename to [a-z_]\w*$/.exec(sql);
  if (table) return retired.has(table[1]);
  const column = /^alter table ([a-z_]\w*) drop column (?:if exists )?([a-z_]\w*)$/.exec(sql) ??
    /^alter table ([a-z_]\w*) rename column ([a-z_]\w*) to [a-z_]\w*$/.exec(sql);
  return !!column && retired.has(column[1] + "." + column[2]);
}

function indexRules(words: string[], rules: Set<Rule>) {
  const index = words[1] === "unique" ? 2 : 1;
  if (words[index] !== "index") return;
  if (index === 2) rules.add("EXISTING_UNIQUE");
  rules.add(words[index + 1] === "concurrently" ? "CONCURRENT_INDEX" : "BLOCKING_INDEX");
}

function alterRules(words: string[], checks: readonly Check[], rules: Set<Rule>) {
  const { table, actions, qualified, next } = alterTable(words);
  if (clauses(words, next, true).some(unsafeDefault)) rules.add("UNSAFE_DEFAULT");
  // validateChecks resolves a registered table in the configured store schema only.
  for (const action of actions) alter(action, table, qualified ? [] : checks, rules);
}

// A replayable guard may put DDL inside a DO block (0041). Read the DDL there, in routine bodies and in
// EXECUTE literals. A list, not recursion: nesting must not exhaust the stack.
function bodyRules(bodies: string[], checks: readonly Check[], rules: Set<Rule>, retired: Set<string> | undefined) {
  for (const body of bodies) {
    for (const nested of statements(body)) {
      const words = lower(nested.words);
      if (words.includes("execute")) bodies.push(...nested.strings);
      for (const [i, word] of words.entries()) {
        if (word === "do") {
          const body = words[i + 1] === "language" ? i + 3 : i + 1;
          if (words[body] === "''") bodies.push(nested.strings[words.slice(0, body).filter((w) => w === "''").length]);
        }
        if (word === "create") indexRules(words.slice(i), rules);
        if (word !== "alter" && word !== "drop") continue;
        const ddl = words.slice(i);
        if (ddl[0] === "alter" && ddl[1] === "table") alterRules(ddl, checks, rules);
        if (retired && breakingIn({ ...nested, words: ddl }).length && !retiredObject(ddl, retired)) rules.add("RUNNER_BREAKING");
        break; // DROP COLUMN belongs to the ALTER TABLE just read.
      }
    }
  }
}

function policy(statement: Statement, checks: readonly Check[], retired: Set<string> | undefined) {
  const words = lower(statement.words);
  const rules = new Set<Rule>();
  if (["begin", "commit", "end", "rollback", "abort"].includes(words[0]) ||
      (["start", "prepare"].includes(words[0]) && words[1] === "transaction")) rules.add("TRANSACTION_CONTROL");
  if (words[0] === "alter" && words[1] === "table") alterRules(words, checks, rules);
  const routine = words[1] === "or" && words[2] === "replace" ? words[3] : words[1];
  if (words[0] === "do" || (words[0] === "create" && ["function", "procedure"].includes(routine))) {
    bodyRules([...statement.strings], checks, rules, retired);
  }
  if (words[0] === "create") {
    indexRules(words, rules);
    const table = words.findIndex((w) => !["create", "global", "local", "temp", "temporary", "unlogged"].includes(w));
    if (words[table] === "table") {
      const { next } = relation(words, words[table + 1] === "if" ? table + 4 : table + 1);
      if (words[next] === "(" && clauses(words, next + 1).some((c) => textWithoutC(c, 1))) rules.add("TEXT_COLLATION");
    }
  }
  for (const [i, word] of words.entries()) {
    if (word !== "update") continue;
    const { table } = relation(words, i + 1);
    const keys = primaryKeys.get(table);
    if (keys && !(statement.batched && bounded(words, table, keys))) rules.add("UNBOUNDED_UPDATE");
  }
  return rules;
}

/** Check each migration before any pending SQL runs. No contract exception applies to a preflight. */
export function findings(file: string, sql: string, version: number, marked: boolean, policyMode: "legacy" | "require-marker" | "compatible", checks: readonly Check[]): string[] {
  const history = published.find(([v]) => v === version);
  const allowed = history && history[1] === createHash("sha256").update(sql).digest("hex") ? history.slice(2) : [];
  const compatible = policyMode === "compatible";
  const retired = compatible && version > 0 ? contracts(sql) : new Set<string>();
  const refusals = compatible && marked ? [`${file} leading comment [RUNNERS_MARKER] ${remedy.RUNNERS_MARKER}`] : [];
  const index = concurrentIndex(sql);
  if (index) {
    if (index === "invalid" || !compatible || !version) refusals.push(`${file} [CONCURRENT_INDEX] ${remedy.CONCURRENT_INDEX}`);
    return refusals;
  }
  for (const [i, statement] of statements(sql).entries()) {
    const rules = policy(statement, checks, compatible ? retired : undefined);
    if ((compatible || (policyMode === "require-marker" && !marked)) && breakingIn(statement).length &&
        !retiredObject(lower(statement.words), retired)) rules.add("RUNNER_BREAKING");
    for (const rule of rules) {
      if (allowed.includes(rule)) continue;
      const advice = rule === "RUNNER_BREAKING" && compatible ? additive : remedy[rule];
      refusals.push(`${file} statement ${i + 1} [${rule}] ${advice}`);
    }
  }
  return refusals;
}
