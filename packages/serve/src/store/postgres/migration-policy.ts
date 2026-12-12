import { createHash } from "node:crypto";
import { alterTable, breakingIn, clauses, identifier, relation, statements, type Statement } from "./migration-lint.js";

const remedy = {
  RUNNER_BREAKING: "Make the change additive or mark it with -- runners: breaking.",
  RUNNERS_MARKER: "Remove -- runners: breaking. From 0045 on, every migration must work with the previous release (CONTRIBUTING.md).",
  CONSTRAINT_VALIDATION: "Add a named CHECK or FOREIGN KEY NOT VALID on the unqualified table, register the table and constraint in VALIDATED_AT_OPEN for validation after commit, and confirm in review that the previous release's writes satisfy it.",
  EXISTING_UNIQUE: "Defer existing-table UNIQUE until a concurrent index execution mode can verify the index before attachment.",
  TEXT_COLLATION: 'Declare each scalar TEXT column with COLLATE "C".',
  UNBOUNDED_UPDATE: "Use a resumable backfill at server open like backfillNativeCommandOwners, or a marked single batch of at most 1000 primary keys.",
  BLOCKING_INDEX: "Defer indexes on runs until a concurrent index execution mode is available.",
  CONCURRENT_INDEX: "CONCURRENTLY requires a separate execution mode outside the migration transaction.",
};
const additive = "Make the change additive. The previous release keeps running on this schema, so split the change across releases (CONTRIBUTING.md).";
type Rule = keyof typeof remedy;
type Check = { readonly table: string; readonly name: string };

// Published SQL must still run on fresh and skipped-version opens. These exceptions never extend
// to another rule, version, companion preflight or edit of the named file.
const published: readonly [number, string, ...Rule[]][] = [
  // 0001:60–63 Initial indexes on an empty table.
  [1, "2366e3fb5c94b31ecb8f412eb2bbe361cbd62a8e97cbc447ee0ff6a0ef7a288e", "BLOCKING_INDEX"],
  // 0004:9 Released outcome set includes cancellation.
  [4, "426ae111a6a024c9f15dc1ba31ca152ffffbc19cf3fa5bf81e31eb92f59d6354", "CONSTRAINT_VALIDATION"],
  // 0005:9 Existing proposals start at round one.
  [5, "3e227ff940bb426adf1f8202e0a9515ee017cd642e92ca5770d05086dca4f107", "CONSTRAINT_VALIDATION"],
  // 0009:8 Nullable command answer starts empty.
  [9, "e0263518e38d7a1ab0326c682c2aaa5c650d0960732c35a8e323e4cda8c3bd87", "CONSTRAINT_VALIDATION"],
  // 0011:9 Nullable revision pin starts empty.
  [11, "efd07de248af267a4d436a7c52117d526b64310251a01e7c90ac9fe2dd8abd64", "CONSTRAINT_VALIDATION"],
  // 0012:3 Nullable revision pin starts empty.
  [12, "feae2b9fa225e9d17cd080e6854771c7b8ed9c48fe68c40041605e4b316d9d65", "CONSTRAINT_VALIDATION"],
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
  // 0023:12 Existing intervals start at zero booked time.
  [23, "dc4164f278937b3c5115dca219f0a3784a2d7a14253b2d4bd838a20e64b65bac", "CONSTRAINT_VALIDATION"],
  // 0026:13 Restores disk from the recorded launch.
  [26, "7cb333804f3cf94f887e9cd3a91191908ca52c711ecc6072b78d0127abc88de8", "UNBOUNDED_UPDATE"],
  // 0027:7 Nullable census starts empty.
  [27, "1742184904133a5a2941eb6b40e5f58d576082732f723a2307f979196e8aba6e", "CONSTRAINT_VALIDATION"],
  // 0030:38 Singleton flag defaults to zero.
  [30, "600c68f88548c73e7e2d5da564f1328171da63a32d2b02a60cae5afa9f2fe770", "CONSTRAINT_VALIDATION"],
  // 0031:10 Existing ledgers start with an empty JSON array.
  [31, "975484a807a6d1f460180a3484afa0e034bdf6875b5cb328b6f8236c83168e4b", "CONSTRAINT_VALIDATION"],
  // 0033:13 Repeatable workspace lookup index.
  [33, "de024db4bd6f0ba89c6f5ece2c4ec645b360b57730898eb4a277abc5ef51e799", "BLOCKING_INDEX"],
  // 0034:20 Singleton flag defaults to zero.
  [34, "d3f8d721a55c941b405bc13aade8e042d823e9c6abca1bb2897e48ad7bdc68ac", "CONSTRAINT_VALIDATION"],
  // 0035:10 Nullable hook starts empty.
  [35, "c9b03f58b9e72e94b9708b17fca9e73070094715ee281e34fb60411ac0e692ba", "CONSTRAINT_VALIDATION"],
  // 0043:19 Separator rewrite guarded by the companion preflight.
  [43, "3c5ef0431efabcc6ae7cc6a2fc9ae453102b9f1324d9cadc347e7a251061861c", "UNBOUNDED_UPDATE"],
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
  if (action.includes("unique")) rules.add("EXISTING_UNIQUE");
  if (!action.some((word) => ["check", "foreign", "references"].includes(word))) return;
  const registered = action[1] === "constraint" && ["check", "foreign"].includes(action[3]) &&
    checks.some((c) => c.table === table && c.name === identifier(action[2]));
  // Its options may follow NOT VALID (DEFERRABLE, INITIALLY DEFERRED).
  const unvalidated = action.some((word, i) => word === "not" && action[i + 1] === "valid");
  if (!registered || !unvalidated) rules.add("CONSTRAINT_VALIDATION");
}

const lower = (words: readonly string[]) => words.map((w) => w.startsWith('"') ? w : w.toLowerCase());

function alterRules(words: string[], checks: readonly Check[], rules: Set<Rule>) {
  const { table, actions, qualified } = alterTable(words);
  // validateChecks resolves a registered table in the configured store schema only.
  for (const action of actions) alter(action, table, qualified ? [] : checks, rules);
}

// A constraint is added again unharmed only from a body that finds it first (a DO block, as 0041's), so read each ALTER
// TABLE in a DO block's or a routine's body, however it is quoted, and in the literals its EXECUTE runs, for the
// constraint rules. Any other literal is text. A list, not recursion: nesting must not exhaust the stack.
function bodyRules(bodies: string[], checks: readonly Check[], rules: Set<Rule>) {
  for (const body of bodies) {
    for (const nested of statements(body)) {
      const words = lower(nested.words);
      if (words.includes("execute")) bodies.push(...nested.strings);
      for (const [i, word] of words.entries()) {
        if (word !== "alter" || words[i + 1] !== "table") continue;
        const found = new Set<Rule>();
        alterRules(words.slice(i), checks, found);
        for (const rule of found) if (rule === "CONSTRAINT_VALIDATION" || rule === "EXISTING_UNIQUE") rules.add(rule);
      }
    }
  }
}

function policy(statement: Statement, checks: readonly Check[]) {
  const words = lower(statement.words);
  const rules = new Set<Rule>();
  if (words[0] === "alter" && words[1] === "table") alterRules(words, checks, rules);
  const routine = words[1] === "or" && words[2] === "replace" ? words[3] : words[1];
  if (words[0] === "do" || (words[0] === "create" && ["function", "procedure"].includes(routine))) {
    bodyRules([...statement.strings], checks, rules);
  }
  if (words[0] === "create") {
    const index = words[1] === "unique" ? 2 : 1;
    if (words[index] === "index") {
      if (words[index + 1] === "concurrently") rules.add("CONCURRENT_INDEX");
      else if (relation(words, words.indexOf("on") + 1).table === "runs") rules.add("BLOCKING_INDEX");
    }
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

/** Check a migration or its preflight before any pending SQL runs. Only historical migrations can use a marker
 *  to admit breaking statements. */
export function findings(file: string, sql: string, version: number, marked: boolean, policyMode: "legacy" | "require-marker" | "compatible", checks: readonly Check[]): string[] {
  const history = published.find(([v]) => v === version);
  const allowed = history && history[1] === createHash("sha256").update(sql).digest("hex") ? history.slice(2) : [];
  const compatible = policyMode === "compatible";
  const refusals = compatible && marked ? [`${file} leading comment [RUNNERS_MARKER] ${remedy.RUNNERS_MARKER}`] : [];
  for (const [i, statement] of statements(sql).entries()) {
    const rules = policy(statement, checks);
    if ((compatible || (policyMode === "require-marker" && !marked)) && breakingIn(statement).length) rules.add("RUNNER_BREAKING");
    for (const rule of rules) {
      if (allowed.includes(rule)) continue;
      const advice = rule === "RUNNER_BREAKING" && compatible ? additive : remedy[rule];
      refusals.push(`${file} statement ${i + 1} [${rule}] ${advice}`);
    }
  }
  return refusals;
}
