import { settledListStatus } from "./run-life-sql.js";

// The store's one schema, version 11 (design 2.1). Nothing migrates into it: the rewrite replaces the old stores, and a store
// an older build made is refused as a version this build does not know. The server sets it up once at its start (a
// store_meta row holds the version); a runner refuses a version it does not know. Version 2 adds the computer ledger;
// version 3 numbers each save of a sign-in (sign_ins.save); version 4 stamps an MCP token's end (mcp_servers.token_until);
// version 5 maps an externally owned agent (agents.external_ref, revisions.external_version); version 6 tells a person's
// stop from a cancel (runs.outcome 'stopped' or 'cancelled'); version 7 keeps a run's learning by round
// (learning_proposals.round: a follow-up to a run that ended looks back again, a round of its own); version 8 adds the
// run-change feed (run_changes), each channel post's tries (channel_attempts) and the claim a post's try settles under
// (channel_posts.claim); version 9 adds where a live viewer answers (computer_viewers.host, a runner's live host,
// live-reach.ts); version 10 pairs a person's own computer (paired_computers, pairing_codes); version 11 keeps a command's answer
// (commands.answer). An agent's MCP tools are pinned on its revision when it is saved (revisions.mcp_pin, REVISIONS_MCP_PIN),
// in place of each run's pin at its first claim (the mcp_pins table): a server open adds the column to a store an earlier
// build of this version made and drops the table, so a revision saved before has no pin until its first run pins it.
// Its monid endpoints are pinned beside them (revisions.monid_pin, REVISIONS_MONID_PIN), added at a server open the same way.
// A run's cost says whether it is the most the run can have cost (runs.cost_upper_bound, RUNS_COST_UPPER_BOUND), added at a
// server open the same way. A run's labels (runs.labels, RUNS_LABELS) are added at a server open the same way, and so is
// a trigger's package mark (triggers.template_id, TRIGGERS_TEMPLATE_ID).
// The template packages imported from GitHub (imported_templates) are a table of their own that nothing
// else reads, so it needs no version: the server adds it at its open to a store an earlier build of this version made
// (IMPORTED_TEMPLATES), as it does the one-answer index. A hosted machine's minted token (minted_tokens, MINTED_TOKENS) is
// added the same way, and so is each runner's word that it is there and whether it refused to claim (runners, RUNNERS),
// and each computer a run made, from its create to its proven delete (computer_intervals, COMPUTER_INTERVALS). Each runner's
// version and slots (runners.version, .slots: RUNNERS_ADDED), each hand-back (hand_backs, HAND_BACKS) and each claim of a
// run with the turn it works and its attempt at it (run_attempts, RUN_ATTEMPTS) are added the same way, and so is the
// learning ledger (learning_ledger, learning_spend: LEARNING_LEDGER, LEARNING_SPEND), and each agent's, run's and imported
// package's workspace (WORKSPACE_ADDED), what the launch hook told a firing's host (trigger_firings.hooked,
// TRIGGER_FIRINGS_HOOKED), the firing opening a trigger's conversation (trigger_conversations.opener,
// TRIGGER_CONVERSATIONS_OPENER), and the fetch group a run's start named (runs.fetch_group, RUNS_FETCH_GROUP). Each imported package is keyed by its workspace and id (IMPORTED_TEMPLATES_KEYS), so each
// workspace's package name is its own: the server makes the table again without the key on its id alone, at its open to
// a store an earlier build of this version made (uploadKeysUpgrade). No runner reads or writes the table.
// Conventions: every time is INTEGER epoch milliseconds; JSON is TEXT checked by json_valid; money is REAL US dollars;
// sealed columns hold ciphertext only (sealed with the server's key outside the store), so the store never sees a secret
// in the clear. Foreign keys are on (the connection's pragma).
//
// STORE_DDL is the control plane and the runs: agents and revisions (with a template's package), runs (state, the claim's
// epoch, runner, claimed_until and wake_at, cost, metrics, summary), commands, idempotency, triggers (their scopes,
// firings, conversations and settings), the channel outbox and told ledger, the review ledger, settings, sealed keys,
// learning state, the MCP registry, pending MCP sign-ins, and the computer ledger. PI_DDL is pi-durable's
// journal tables, keyed by run_id (store/journal): one schema for every run's journal, so a query joins runs and their
// journals.

// Version 12 keeps each run's listing on its row (RUN_LISTING_COLUMNS): what a runs list shows of it, so a list reads rows
// alone. Version 13 names the runner in a process of its own that minted a hosted machine's token (minted_tokens.runner,
// .incarnation), the run the machine works for (.run), why the server refused to relay its dial (.refused), and where each
// such runner takes the dials the server relays to it (runners.host and .port, dial-relay.ts). Version 14 keeps when a run or
// an agent was purged (runs.purged_at, agents.purged_at; DELETE /runs/{id} and /agents/{id}, agent-delete.ts): its row is
// then a tombstone, its content gone and its cost kept. Version 15 keeps the disk a run's launch named as its own
// (runs.disk; a run on one learns nothing, learn/learning-of.ts). Version 16 keeps no epoch on a learning ledger row
// (learning_ledger; 15 kept one, which a runner of 15 writes at each end and this build's end does not). Version 17 keeps
// each agent's learning as rows (LEARNING_ROWS) in place of a git folder and settings keys: a runner of an earlier build
// would still write learning where this server neither reads nor purges it, so it must not open the store (it opens only
// its own version). Version 18 keeps whether the server has recorded again each ledger row a build before the follow-up
// split wrote (store_meta.ledger_rerecorded, run-patch.ts backfillLedger): a runner of 17 still writes a reopened run's
// row with its job at the first round's figure, after the pass that records it again, so it must not open the store;
// and each runner's row says the version its build knows (runners.knows), so the server marks that pass done only once
// none of 17 is there. Version 19 keys a workflow journal's documents by their journal key and id joined by U+0001, not
// NUL (workflow/store.ts effectKey, which pi-durable 1.8 requires): a runner of 18 would look them up under the NUL key and
// miss them, so it must not open the store.
// The server upgrades these in place at its open (listingUpgrade from 11, relayUpgrade from 12, purgeUpgrade from 13,
// diskUpgrade from 14, ledgerUpgrade from 15, learningRowsUpgrade from 16, splitUpgrade from 17, then effectKeyUpgrade
// from 18 and the learning checks from 19). Version 20 requires positive learning versions and valid JSON in
// non-null workflow writers. A runner of this build waits for the server to install both tables' checks.
export const SCHEMA_VERSION = 20;

/** One answer per approval of a run: a second approve or deny command naming the same approval is refused
 *  (StoreConstraint), so the first answer a person gives wins from the moment it is written, before the runner takes it
 *  (runs-over-store.ts approve). In STORE_DDL, and added at a server open to a store an earlier build of this version made. */
/** One unrefused answer per approval of a run: an answer the runner refused (its run could not resume) holds no place, so
 *  the person can answer again. */
export const ONE_ANSWER_INDEX = "commands_one_answer";
/** The connector's own command rows, without parsing another connector's events on every heartbeat. */
export const NATIVE_COMMANDS_INDEX = `CREATE INDEX IF NOT EXISTS settings_native_commands ON settings (connector_id, key) WHERE key >= 'native.remote.command.' AND key < 'native.remote.command/'`;

export const COMMANDS_ONE_ANSWER = `CREATE UNIQUE INDEX IF NOT EXISTS ${ONE_ANSWER_INDEX} ON commands (run_id, json_extract(body, '$.approval')) WHERE kind IN ('approve', 'deny') AND refused IS NULL`;

const json = (column: string, nullable = false) => `${column} TEXT${nullable ? "" : " NOT NULL"} CHECK (${column} IS NULL OR json_valid(${column}))`;

/** A revision's MCP pin, as its save listed the tools (JSON, null when it grants no MCP tool). In STORE_DDL, and added at a
 *  server open to a store an earlier build of this version made (one that pinned each run in mcp_pins, dropped at that open). */
export const REVISIONS_MCP_PIN = `ALTER TABLE revisions ADD COLUMN ${json("mcp_pin", true)}`;
/** A revision's monid pin (JSON, null for none): in STORE_DDL, and added at a server open as REVISIONS_MCP_PIN is. */
export const REVISIONS_MONID_PIN = `ALTER TABLE revisions ADD COLUMN ${json("monid_pin", true)}`;
/** Whether a run's stored cost (cost_usd) is the most it can have cost, not its cost: 1 when it counts a request cut with
 *  no answer at what its cap held for it (runner.ts CUT_AT_HOLD), written in the end's commit with the cost; 0 otherwise,
 *  an unknown cost's included. */
const COST_UPPER_BOUND = "cost_upper_bound INTEGER NOT NULL DEFAULT 0 CHECK (cost_upper_bound IN (0, 1))";
/** The bound beside a run's cost: in STORE_DDL, and added at a server open to a store an earlier build of this version made,
 *  as REVISIONS_MCP_PIN is (a run it ended reads 0: an exact cost or an unknown one, as it was read then). */
export const RUNS_COST_UPPER_BOUND = `ALTER TABLE runs ADD COLUMN ${COST_UPPER_BOUND}`;
/** A run's labels (JSON, null for none): in STORE_DDL, and added at a server open to a store an earlier build of this version
 *  made, as RUNS_COST_UPPER_BOUND is (a run started before reads as given none). */
export const RUNS_LABELS = `ALTER TABLE runs ADD COLUMN ${json("labels", true)}`;
/** Version 14 → 15 on SQLite (the server's open, sqlite/store.ts), given the runs' columns now: each run's disk
 *  (RunRow.disk), written for every run already there from its launch body, as a new run's is at its create, and the
 *  version, in one durable write. A run whose launch named no disk of its own reads as the default disk's, and so does a
 *  run purged before (its launch body gone): nothing of it is left to learn from. */
export function diskUpgrade(runColumns: ReadonlySet<string>): readonly string[] {
  return [
    ...(runColumns.has("disk") ? [] : ["ALTER TABLE runs ADD COLUMN disk TEXT"]),
    "UPDATE runs SET disk = (SELECT json_extract(body, '$.archil_disk.disk_id') FROM run_launch WHERE run_launch.run_id = runs.id AND json_extract(body, '$.archil_disk.kind') = 'launch')",
    "UPDATE store_meta SET schema_version = 15 WHERE singleton = 1",
  ];
}
/** Version 16 → 17 on SQLite (the server's open, sqlite/store.ts, after ledgerUpgrade, which writes 16): each agent's
 *  learning as rows (LEARNING_ROWS, made at the same open) and the version, so no runner of an earlier build (which knows
 *  16 or before) opens the store again. */
export function learningRowsUpgrade(): readonly string[] {
  return [...LEARNING_ROWS, "UPDATE store_meta SET schema_version = 17 WHERE singleton = 1"];
}
/** Version 17 → 18 on SQLite (the server's open, sqlite/store.ts, last), given the runners' columns now: the version
 *  each runner's build knows (runners.knows, RUNNERS) where missing, every row there null (a runner of 17's), and the
 *  version; its mark (STORE_META_LEDGER_RERECORDED) added at the same open. No runner of 17, whose end writes a reopened
 *  run's ledger row under the split before (its job the first round's figure), opens the store again; one still there
 *  holds the mark until its row goes stale and its claims are handed back (run-patch.ts backfillLedger). */
export function splitUpgrade(runnerColumns: ReadonlySet<string>): readonly string[] {
  return [...(runnerColumns.has("knows") ? [] : ["ALTER TABLE runners ADD COLUMN knows INTEGER"]), "UPDATE store_meta SET schema_version = 18 WHERE singleton = 1"];
}
/** The document kinds of a workflow journal keyed by effectKey (workflow/store.ts), as the journal stores a kind: JSON text
 *  (store/journal/storage.ts encodeIndexedString). */
export const EFFECT_KEY_KINDS = ['"agentrun.effects"', '"agentrun.items"', '"agentrun.states"'] as const;
/** In a key kept as JSON text, the escape of NUL (`\u0000`) or of U+0001 (`\u0001`) that is a character of the key:
 *  preceded by an even number of backslashes (none, or escaped ones), never a backslash the key held followed by that
 *  text. The run of escaped backslashes before it is group 1. */
const ESCAPED_NUL = /(?<!\\)((?:\\\\)*)\\u0000/;
const ESCAPED_SEPARATOR = /(?<!\\)(?:\\\\)*\\u0001/;
/** Whether a key kept as JSON text holds U+0001, which effectKeyUpgrade joins with (the check Postgres migration 0043 runs
 *  first). */
export const holdsEffectKeySeparator = (text: string): boolean => ESCAPED_SEPARATOR.test(text);
/** `text` (a document's key_value or record, JSON text) with the NUL that joined its journal key and effect id (its one
 *  NUL: effectKey refused one in either part) written as U+0001, EFFECT_KEY_SEPARATOR; the same as Postgres migration
 *  0043's regexp_replace. */
export const rekeyedText = (text: string): string => text.replace(ESCAPED_NUL, "$1\\u0001");
/** Version 18 → 19 on SQLite (the server's open, sqlite/store.ts, after splitUpgrade), given each workflow document whose
 *  key holds NUL (EFFECT_KEY_KINDS, family 1): its key_value and record rewritten (rekeyedText), and the version, so a run
 *  started before opens its journal under pi-durable 1.8, and no runner of 18 opens the store again. Refused (Error), and
 *  nothing written, when a key already holds U+0001, which the rewrite would make ambiguous; Postgres's check refuses the
 *  same. */
export function effectKeyUpgrade(rows: readonly { run_id: string; id: number; key_value: string; record: string }[]): readonly { sql: string; params: (string | number)[] }[] {
  const held = rows.find((row) => holdsEffectKeySeparator(row.key_value));
  if (held) throw new Error(`run ${held.run_id} keeps workflow document ${held.id} under a key that holds U+0001, which this version joins a journal key and an effect id with: end or delete that run (its journal cannot be opened after pi-durable 1.8), then start the server again`);
  return [
    ...rows.map((row) => ({ sql: `UPDATE ${PI_TABLE.documents} SET key_value = ?, record = ? WHERE run_id = ? AND id = ?`, params: [rekeyedText(row.key_value), rekeyedText(row.record), row.run_id, row.id] })),
    { sql: "UPDATE store_meta SET schema_version = 19 WHERE singleton = 1", params: [] },
  ];
}
/** A trigger's package mark (TriggerRow.templateId): the id of the template package whose apply made or last kept it, null
 *  for one a person made. In STORE_DDL, and added at a server open to a store an earlier build of this version made, as
 *  RUNS_LABELS is (a trigger made before reads as no package's). */
export const TRIGGERS_TEMPLATE_ID = "ALTER TABLE triggers ADD COLUMN template_id TEXT";
/** What the launch hook told the host of a firing's run (FiringRow.hooked). In STORE_DDL, and added at a server open to a
 *  store an earlier build of this version made, as TRIGGERS_TEMPLATE_ID is (a firing handed before reads as told nothing).
 *  No runner reads firings, so none waits for it. */
export const TRIGGER_FIRINGS_HOOKED = `ALTER TABLE trigger_firings ADD COLUMN ${json("hooked", true)}`;
/** The firing opening a trigger's conversation (ConversationRow.opener). In STORE_DDL, and added at a server open to a
 *  store an earlier build of this version made, as TRIGGER_FIRINGS_HOOKED is (a conversation kept before reads as no
 *  firing opening it). No runner reads conversations, so none waits for it. */
export const TRIGGER_CONVERSATIONS_OPENER = "ALTER TABLE trigger_conversations ADD COLUMN opener TEXT";
/** A run's census (RunLaunchRow.census, run-census.ts): in STORE_DDL, and added at a server open to a store an earlier
 *  build of this version made, as RUNS_LABELS is (a run ended before reads as never handed a secret). */
export const RUN_LAUNCH_CENSUS = `ALTER TABLE run_launch ADD COLUMN ${json("census", true)}`;
/** The census "pending" of 0.1.0-beta.57, which marked a launch holding sealed bytes until an end counted them. This build
 *  keeps no such state: the server open that makes RUN_LAUNCH_CENSUS_ERASED settles each one left as this build reads it,
 *  as Postgres migration 0029 does. A launch still holding its sealed bytes gets null (its end counts them), and one an
 *  end erased gets "unscanned" (nothing counted them, so its files are withheld). */
export const RUN_LAUNCH_CENSUS_SETTLE = `UPDATE run_launch SET census = CASE WHEN sealed IS NULL THEN '"unscanned"' ELSE NULL END WHERE census = '"pending"'`;
/** An update that erases a launch's sealed bytes and leaves its census null writes "unscanned", as Postgres migration 0029's
 *  trigger does. This build's end always names a census when it erases them, so only an end by a runner of
 *  0.1.0-beta.56 or earlier, still live beside this server, does that: its run's files are withheld, never read cut of
 *  the server's values alone. */
export const RUN_LAUNCH_CENSUS_ERASED = `CREATE TRIGGER IF NOT EXISTS run_launch_census_erased AFTER UPDATE OF sealed ON run_launch
  WHEN OLD.sealed IS NOT NULL AND NEW.sealed IS NULL AND OLD.census IS NULL AND NEW.census IS NULL
  BEGIN UPDATE run_launch SET census = '"unscanned"' WHERE run_id = NEW.run_id; END`;
/** Whether the store holds RUN_LAUNCH_CENSUS_ERASED: a store no server of this build opened yet holds none. */
export const RUN_LAUNCH_CENSUS_ERASED_MADE = `SELECT 1 AS found FROM sqlite_master WHERE type = 'trigger' AND name = 'run_launch_census_erased'`;

/** The table of the template packages imported (POST /v2/templates/import), named `table`: each one's id
 *  (`github:<owner>/<repo>[/<path>]`, or `upload:<name>`), its source as given (ref and all), the full commit SHA read,
 *  the GitHub account that publishes it, its files as read (`files`, a JSON object of path to base64) and its workspace.
 *  Keyed by workspace and id (IMPORTED_TEMPLATES_KEYS): a re-import of the id in its workspace replaces the row. */
const importedTemplatesTable = (table: string) => `CREATE TABLE IF NOT EXISTS ${table} (
    id TEXT NOT NULL,
    source TEXT NOT NULL,
    sha TEXT NOT NULL,
    publisher TEXT NOT NULL,
    ${json("files")},
    imported_at INTEGER NOT NULL,
    workspace TEXT
  ) STRICT`;
/** The imported template packages (importedTemplatesTable). The server checks the files again as it loads them at its
 *  start (templates.ts readPackage); nothing in them runs. In STORE_DDL, and added at a server open to a store an earlier
 *  build of this version made. */
export const IMPORTED_TEMPLATES = importedTemplatesTable("imported_templates");
/** An imported package's key: its workspace and id, or its id alone among those of no workspace (workspace null). */
export const IMPORTED_TEMPLATES_KEYS: readonly string[] = [
  "CREATE UNIQUE INDEX IF NOT EXISTS imported_templates_in_workspace ON imported_templates (workspace, id) WHERE workspace IS NOT NULL",
  "CREATE UNIQUE INDEX IF NOT EXISTS imported_templates_of_none ON imported_templates (id) WHERE workspace IS NULL",
];
/** An imported_templates an earlier build of this version made, keyed by its id alone (`id TEXT PRIMARY KEY`), made again
 *  at a server's open (sqlite/store.ts addWorkspaceColumns): each row copied in the workspace it had (the column is there
 *  by then: WORKSPACE_ADDED), keyed by IMPORTED_TEMPLATES_KEYS. The version stays, as no runner reads the table. */
export function uploadKeysUpgrade(): readonly string[] {
  return [
    "DROP TABLE IF EXISTS imported_templates_keyed",
    importedTemplatesTable("imported_templates_keyed"),
    "INSERT INTO imported_templates_keyed (id, source, sha, publisher, files, imported_at, workspace) SELECT id, source, sha, publisher, files, imported_at, workspace FROM imported_templates",
    "DROP TABLE imported_templates",
    "ALTER TABLE imported_templates_keyed RENAME TO imported_templates",
    ...IMPORTED_TEMPLATES_KEYS,
  ];
}

/** The workspace of each agent, run and imported template package (workspace-scope.ts): the opaque name a scoped request
 *  made the row in, null for one made unscoped (every row before it). A run with none reads as its agent's. In STORE_DDL,
 *  and added where missing at a server open to a store an earlier build of this version made, with its indexes
 *  (WORKSPACE_INDEXES), as LEARNING_LEDGER_ADDED is. No runner reads or writes it, so a runner waits for nothing. */
export const WORKSPACE_ADDED: Readonly<Record<"agents" | "runs" | "imported_templates", string>> = {
  agents: "ALTER TABLE agents ADD COLUMN workspace TEXT",
  runs: "ALTER TABLE runs ADD COLUMN workspace TEXT",
  imported_templates: "ALTER TABLE imported_templates ADD COLUMN workspace TEXT",
};
/** The fetch group a run's start named in the AgentRun-Fetch-Group header (fetch-group.ts): the name its web_fetch reads
 *  are counted under with other runs' when it is in no workspace (Runs.fetchScope), null for a run started without one
 *  (every run before it). It scopes nothing: no read, list or write is held to it. In STORE_DDL, and added at a server open
 *  to a store an earlier build of this version made, as TRIGGER_FIRINGS_HOOKED is. A runner reads it at each claim, so a
 *  runner of this build waits for the server that adds it. */
export const RUNS_FETCH_GROUP = "ALTER TABLE runs ADD COLUMN fetch_group TEXT";
/** A workspace's agents and runs in the lists' order (Agents.list, Runs.listed with a workspace). */
export const WORKSPACE_INDEXES: readonly string[] = [
  "CREATE INDEX IF NOT EXISTS agents_by_workspace ON agents (workspace, created_at)",
  "CREATE INDEX IF NOT EXISTS runs_by_workspace ON runs (workspace, started_at)",
];

/** A hosted machine's minted token (a dial provider's create, spec/computer/attach.md): its computerd dials the attach
 *  socket and fetches the daemon with it. By the machine (its name, from its create's request id): the token's SHA-256
 *  alone (hex), what the machine must say it is at hello (kind, os, arch), and when the token ends (`expires_at`, the
 *  machine's backstop) or was revoked (its delete). A row past its end goes at the next mint. `runner` and `incarnation`
 *  (version 13): the runner in a process of its own that minted it, and its incarnation, to which the server relays the
 *  machine's socket (dial-relay.ts); null for the server's own process. `run` (version 13): the run the machine works for,
 *  as its create named it, which the words about its dial say; null for a machine of no run. `refused` (version 13): why
 *  the server refused to relay its dial, in its 503's words (never the token), which the minting runner's create reads to
 *  end its wait; null while none was, and again at a mint. In STORE_DDL, and added at a server open to a store an earlier
 *  build of this version made. */
export const MINTED_TOKENS = `CREATE TABLE IF NOT EXISTS minted_tokens (
    machine TEXT PRIMARY KEY,
    token_sha256 TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    os TEXT NOT NULL,
    arch TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    created_at INTEGER NOT NULL,
    runner TEXT,
    incarnation TEXT,
    run TEXT,
    refused TEXT
  ) STRICT`;

/** Each computer a run's claim made through its provider (a sandbox, a desktop, a phone), by the provider's own id for it:
 *  so an operator can see how long each lived for its run, find one left running after its run, and match the provider's
 *  invoice by its id. `kind`, and what it was made with (`gpu_type` and `gpu_count`, `cpus`, `memory_mb`, `disk_gb`): the
 *  provider's own figures where its answer gave them (CreatedComputer.resources), else what its create asked, null where
 *  neither says (a hosted vendor that sizes its own machines and says nothing): never a guess. `booked_ms`: how much of
 *  its time a claim of its run booked on the run's ledger (compute-cost.ts), the rest being time no claim held. `kept`: 1 once
 *  the run's park kept it past the claim (computer-kept.ts). `ended_at`: written once, only when the provider's delete of
 *  it answered ok; null while none did (still running, or its delete failed or was never asked), never a guessed end.
 *  `connected_at`: when a claim's connection to it first stood, written once; 0 while none has, null on a row of a build
 *  that did not keep it. Not
 *  the agent's own computer (it outlives every run), a paired one or --faux's. In STORE_DDL, and added at a server open to
 *  a store an earlier build of this version made, as MINTED_TOKENS is. */
export const COMPUTER_INTERVALS = `CREATE TABLE IF NOT EXISTS computer_intervals (
    provider TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    kind TEXT,
    gpu_type TEXT,
    gpu_count INTEGER,
    cpus REAL,
    memory_mb INTEGER,
    disk_gb REAL,
    started_at INTEGER NOT NULL,
    kept INTEGER NOT NULL DEFAULT 0 CHECK (kept IN (0, 1)),
    ended_at INTEGER,
    booked_ms INTEGER NOT NULL DEFAULT 0 CHECK (booked_ms >= 0),
    connected_at INTEGER,
    PRIMARY KEY (provider, provider_id)
  ) STRICT`;
/** The columns a computer_intervals an earlier build of this version made lacks (its disk, its booked time and its first connection), each
 *  added at a server open where missing (sqlite/store.ts). */
export const COMPUTER_INTERVALS_ADDED: Readonly<Record<string, string>> = {
  disk_gb: "ALTER TABLE computer_intervals ADD COLUMN disk_gb REAL",
  booked_ms: "ALTER TABLE computer_intervals ADD COLUMN booked_ms INTEGER NOT NULL DEFAULT 0 CHECK (booked_ms >= 0)",
  connected_at: "ALTER TABLE computer_intervals ADD COLUMN connected_at INTEGER",
};
/** A run's computers, read by its run (store.computerIntervals.forRun). */
export const COMPUTER_INTERVALS_RUN = "CREATE INDEX IF NOT EXISTS computer_intervals_run ON computer_intervals (run_id, started_at)";
/** Each stretch of a computer's time a claim of its run held and its run's ledger refused to book (the claim lost the run:
 *  its epoch is no longer the run's), from `from_ms` to `to_ms` on the runner's clock, as the claim's steps named it
 *  (compute-cost.ts book), with `priced` (JSON: each resource it booked, its figure a second and its rate, as that claim
 *  priced them): owed, for the run's next claim to book with those refs and those prices (bookOwed), which then deletes it
 *  and adds its time to the computer's booked_ms. Made at a server open where missing, as COMPUTER_INTERVALS is. */
export const COMPUTER_OWED = `CREATE TABLE IF NOT EXISTS computer_owed (
    provider TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    from_ms INTEGER NOT NULL,
    to_ms INTEGER NOT NULL CHECK (to_ms > from_ms),
    priced TEXT NOT NULL,
    PRIMARY KEY (provider, provider_id, from_ms)
  ) STRICT`;

/** A run's machine (resource identifies the incarnation, provider and ref), an agent's one slot (empty resource)
 *  or a run's mount removal (disk). The revision guards a change to the subject's record. A keeper being taken
 *  still occupies the run's slot, while an older machine ending can coexist. Cleanup survives a run's purge. */
export const COMPUTER_LEASES: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS computer_leases (
    server_id TEXT NOT NULL,
    subject TEXT NOT NULL CHECK (subject IN ('run', 'agent', 'mount')),
    owner_id TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision > 0),
    state TEXT NOT NULL,
    deadline_ms INTEGER,
    record TEXT NOT NULL CHECK (json_valid(record)),
    PRIMARY KEY (server_id, subject, owner_id, resource_id),
    CHECK ((subject = 'agent') = (resource_id = ''))
  ) STRICT`,
  `CREATE UNIQUE INDEX IF NOT EXISTS computer_leases_keeper ON computer_leases (server_id, owner_id)
    WHERE subject = 'run' AND state IN ('kept', 'taking')`,
];

/** Each runner's word that it is there (runner/presence.ts), every runner's, beside a server or in a process of its own:
 *  its name, its incarnation (its process since its start, the one its relay's minted tokens and proofs name), why it
 *  refused to claim any run (`refused`, its words; null for one that claims), where its relay's attach listener takes the
 *  dials the server relays to it (`host` and `port`, dial-relay.ts; null for a runner with no relay) and when it last said
 *  it was there. The server reads them for whether any runner here can take a run (a launch's 503 runner_refused,
 *  capabilities' runner_refused, health's runner check) and where to relay a dial (computer-attach.ts liveRelays). In
 *  STORE_DDL. A store an earlier build of version 13 made kept the relays in a table of their own (runner_relays): the
 *  server's open drops it and makes this one (sqlite/store.ts), as it drops browser_viewers, with no version: the rows
 *  are heartbeats renewed every 10 s, so none is copied, and a runner waits for that server (StoreAwaitsServer).
 *  `knows`: the store's schema version the runner's build knows (RunnerRow.knows), null on a row a runner of 17 wrote:
 *  added where missing by the split's step (splitUpgrade). */
export const RUNNERS = `CREATE TABLE IF NOT EXISTS runners (
    runner TEXT PRIMARY KEY,
    incarnation TEXT NOT NULL,
    refused TEXT,
    host TEXT,
    port INTEGER,
    seen_at INTEGER NOT NULL,
    version TEXT,
    slots INTEGER,
    knows INTEGER
  ) STRICT`;
/** What a runner says of itself for the server's capacity read (GET /v2/capacity, capacity.ts): its build's version
 *  (`version`) and the most runs it holds at once (`slots`), each null on a row an earlier build wrote. In RUNNERS, and
 *  added where missing at a server open to a runners table an earlier build of this version made, as
 *  COMPUTER_INTERVALS_ADDED is: nullable, so nothing is copied and no row is refused. */
export const RUNNERS_ADDED: Readonly<Record<string, string>> = {
  version: "ALTER TABLE runners ADD COLUMN version TEXT",
  slots: "ALTER TABLE runners ADD COLUMN slots INTEGER",
};
/** Each hand-back (store.release that leaves its run running: a runner's drain, a loop that closed itself, a claim given
 *  back): the run, the runner that let it go, the epoch it let go of and when, on the deadlines' clock. Counts and ids
 *  only; the capacity read (capacity.ts) counts the rows within its window. A release's own write keeps it, in the same
 *  transaction, and removes the rows older than HAND_BACKS_KEPT_MS. In STORE_DDL, and made at a server open on a store an
 *  earlier build of this version made. */
export const HAND_BACKS = `CREATE TABLE IF NOT EXISTS hand_backs (
    run_id TEXT NOT NULL,
    runner TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    at INTEGER NOT NULL
  ) STRICT`;
/** The hand-backs by time, for the capacity read's window and the release's prune. */
export const HAND_BACKS_AT = "CREATE INDEX IF NOT EXISTS hand_backs_at ON hand_backs (at)";
/** A run's hand-backs, for its purge and its delete (dropRunContent), so neither scans every hand-back kept. */
export const HAND_BACKS_RUN = "CREATE INDEX IF NOT EXISTS hand_backs_run ON hand_backs (run_id)";
/** How long a hand-back's row is kept: the longest window the capacity read takes. */
export const HAND_BACKS_KEPT_MS = 24 * 60 * 60_000;

/** An agent's learning as versioned rows (store.learning: seed, itemsAt, save, purgeRun, reset, erase, diff).
 *  - learning_saves: each save of the agent's learning, one version (1, 2, ...), its id (40 hex, random: what a run's
 *    seed and the log name), its kind (`init`, the empty first one a run's seed makes; a `run`'s merge; a `person`'s
 *    change; `purged`, a purged run's), who saved it and why (`change`: its reason and the paths it changed), and a
 *    run's merge key (one merge a run's round). A purged run's save keeps its version, id and merge key (a seed read
 *    from it stays held, and the round never merges again) and loses its words (`by_run`, `change`).
 *  - learning_items: each item's versions, never updated by a save (a run's purge rewrites the workflow versions that
 *    held its files): a note (one line of corrections.md, `pos` its place) or a
 *    workflow (its folder's files as one JSON object of path to text, `digest` its workflow.json's). The item at a
 *    version is its newest row at or before it; a null body is gone. A workflow's `writers`: each file's writer, the run
 *    whose merge changed it to its text (a merge that gives a file unchanged, and a person's edit of it, keep the writer
 *    before; null: a person's own file), so a run's purge takes each file it wrote back to its text before, file by
 *    file. `by_run`: a note's run; a workflow's, its workflow.json's writer (what its promotions are of).
 *  - learning_records: the agent's promotion records, grades and audit rows, each its data whole, never trimmed; its
 *    run, workflow and digest read out for a purge.
 *  The CHECKs also allow kinds no code writes yet: a `label` item, and `lifecycle` and `note` records (the follow-up
 *  PRs write them; Postgres 0032_learning_rows.sql has the same CHECKs). A run's purge deletes every item of
 *  the run's but a workflow, a label too, and every record whose run is the run (learning-rows.ts dropRunLearning). A PR
 *  that first writes a lifecycle or note record whose data names another run extends the purge's scrub
 *  (learning-rows.ts forgetRunRecords) in the same PR.
 *  In STORE_DDL, and made at a server open on a store an earlier build of this version made. */
export const LEARNING_TABLES = {
  learning_saves: `(
    agent_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK (version >= 1),
    id TEXT NOT NULL,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('init', 'run', 'person', 'purged')),
    by_run TEXT,
    merge_key TEXT,
    ${json("change")},
    PRIMARY KEY (agent_id, version)
  ) STRICT`,
  learning_items: `(
    agent_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('note', 'workflow', 'label')),
    name TEXT NOT NULL,
    version INTEGER NOT NULL CHECK (version >= 1),
    body TEXT,
    by_run TEXT,
    change TEXT NOT NULL,
    person INTEGER NOT NULL,
    pos INTEGER NOT NULL,
    digest TEXT,
    ${json("writers", true)},
    at INTEGER NOT NULL,
    PRIMARY KEY (agent_id, kind, name, version)
  ) STRICT`,
} as const;

export const LEARNING_INDEXES: readonly string[] = [
  "CREATE UNIQUE INDEX IF NOT EXISTS learning_saves_id ON learning_saves (agent_id, id)",
  "CREATE UNIQUE INDEX IF NOT EXISTS learning_saves_merge ON learning_saves (agent_id, merge_key)",
  "CREATE INDEX IF NOT EXISTS learning_saves_run ON learning_saves (by_run)",
  "CREATE INDEX IF NOT EXISTS learning_items_version ON learning_items (agent_id, version)",
  "CREATE INDEX IF NOT EXISTS learning_items_run ON learning_items (by_run)",
];

export const LEARNING_ROWS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS learning_saves ${LEARNING_TABLES.learning_saves}`,
  `CREATE TABLE IF NOT EXISTS learning_items ${LEARNING_TABLES.learning_items}`,
  ...LEARNING_INDEXES,
  `CREATE TABLE IF NOT EXISTS learning_records (
    agent_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('promotion', 'grade', 'audit', 'lifecycle', 'note')),
    seq INTEGER NOT NULL,
    run_id TEXT,
    workflow TEXT,
    digest TEXT,
    ${json("data")},
    at INTEGER NOT NULL,
    PRIMARY KEY (agent_id, kind, seq)
  ) STRICT`,
  "CREATE INDEX IF NOT EXISTS learning_records_run ON learning_records (run_id)",
];

/** A pane's live agent session a person's own agent CLI attaches to (EXPERIMENTAL, agent-attach.ts): one row per
 *  run and CLI (`cli`: "codex"; the check admits every CLI a pane is built for, the API only the ones this build ships), where the session answers (`host`, a runner's live host, none for the server's own
 *  machine, live-reach.ts; `port`) and its token sealed (sealedAt.agentAttach), written under the claim of `runner` at
 *  `epoch`. Gone with the run's end, a take or reclaim at a newer epoch, the session's stop, and the run. A table no
 *  earlier build reads: in STORE_DDL, and made at a server open on a store an earlier build of this version made, as
 *  HAND_BACKS is; a runner that finds none hands over no session (the attach is refused, the run goes on). */
export const AGENT_ATTACHES = `CREATE TABLE IF NOT EXISTS agent_attaches (
    run_id TEXT NOT NULL REFERENCES runs ON DELETE CASCADE,
    cli TEXT NOT NULL CHECK (cli IN ('codex', 'pi', 'claude', 'agy')),
    host TEXT,
    port INTEGER NOT NULL,
    sealed BLOB NOT NULL,
    at INTEGER NOT NULL,
    runner TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    PRIMARY KEY (run_id, cli)
  ) STRICT`;

/** EXPERIMENTAL (runner/pane-loop.ts): an agent's newest pane: the run that is its agent's pane (Runs.create `pane`),
 *  each pane by name in AGENT_NAMED_PANES beside it. A row whose run has ended is stale: the next pane start of the agent takes its place, in the
 *  transaction that makes its run, so no end path keeps it. A table no earlier build reads: in STORE_DDL, and made at a
 *  server open on a store an earlier build of this version made, as AGENT_ATTACHES is. */
export const AGENT_PANES = `CREATE TABLE IF NOT EXISTS agent_panes (
    agent_id TEXT PRIMARY KEY REFERENCES agents ON DELETE CASCADE,
    run_id TEXT NOT NULL REFERENCES runs ON DELETE CASCADE
  ) STRICT`;

/** EXPERIMENTAL (runner/pane-loop.ts): an agent's panes by name, each the run that is that pane (Runs.create `pane`).
 *  AGENT_PANES keeps the agent's newest pane beside it, which an earlier build reads; a live AGENT_PANES row with no row
 *  here is the agent's pane `main` (Runs.livePanes). A row whose run has ended is stale: the next start of that name takes
 *  its place. No foreign key, as on Postgres (0050_agent_named_panes.sql): a run's delete drops its row (dropRunContent).
 *  A table no earlier build reads: in STORE_DDL, and made at a server open on a store an earlier build made. */
export const AGENT_NAMED_PANES = `CREATE TABLE IF NOT EXISTS agent_named_panes (
    agent_id TEXT NOT NULL,
    name TEXT NOT NULL,
    run_id TEXT NOT NULL,
    PRIMARY KEY (agent_id, name)
  ) STRICT`;

/** The trigger firings a server has in hand (Triggers.hold): `drive`, being driven by it; `room`, given its trigger's room
 *  by it, with what came of it not written yet; `start`, its host's start of the run being written there. A server that
 *  goes down leaves its rows, which count for nothing past `held_until`. No foreign key, as on Postgres
 *  (0051_trigger_holds.sql). A table no earlier build reads: in STORE_DDL, and made at a server open on a store an earlier
 *  build made. */
export const TRIGGER_HOLDS = `CREATE TABLE IF NOT EXISTS trigger_holds (
    trigger_id TEXT NOT NULL,
    key TEXT NOT NULL,
    holder TEXT NOT NULL,
    kind TEXT NOT NULL,
    held_until INTEGER NOT NULL,
    PRIMARY KEY (trigger_id, key, holder, kind)
  ) STRICT`;

/** The computers that live as long as a coding task (store.taskComputers, task-computers.ts): one row per task, and one
 *  event per write of it that says what was done and who asked. A task's name (`task_id`) is its workspace's own, or its
 *  own among those of no workspace (`workspace` null): `task_key` holds the two as one value that is never null, so one
 *  UNIQUE of the table keeps both, where a null in it would match nothing. What is written during a change of a row's
 *  state names the change (`change_id`), which holds the row until `change_until`. `running_since` is set while a machine
 *  of it may run.
 *  No foreign key to runs: a computer outlives the run that took it last (`run_id`). Tables no earlier build reads: in
 *  STORE_DDL, and made at a server open on a store an earlier build made. On Postgres: 0053_task_computers.sql. */
export const TASK_COMPUTERS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS task_computers (
    id TEXT PRIMARY KEY,
    workspace TEXT,
    task_id TEXT NOT NULL,
    task_key TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL UNIQUE,
    run_id TEXT,
    repo TEXT,
    branch TEXT,
    base_commit TEXT,
    template TEXT NOT NULL,
    state TEXT NOT NULL,
    revision INTEGER NOT NULL,
    runner_count INTEGER NOT NULL,
    computer_count INTEGER NOT NULL,
    machine_name TEXT,
    machine_id TEXT,
    agent_seen_at INTEGER,
    visitor_seen_at INTEGER,
    limit_ms INTEGER NOT NULL,
    ran_ms INTEGER NOT NULL,
    running_since INTEGER,
    limit_at INTEGER,
    change_id TEXT,
    change_kind TEXT,
    change_holder TEXT,
    change_until INTEGER,
    error TEXT,
    closing_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS task_computer_events (
    computer_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    cause TEXT NOT NULL,
    detail TEXT,
    PRIMARY KEY (computer_id, revision)
  ) STRICT`,
];

/** A computer that belongs to one person in one workspace (store.ownedComputers, OwnedComputerRow): the columns of
 *  paired_computers, then whose it is. A table of its own, never columns there: an earlier build reads paired_computers as
 *  the operator's, and does not read this one, so it can never take such a computer for the operator's. In STORE_DDL, and
 *  made at a server open on a store an earlier build made. */
export const OWNED_COMPUTERS = `CREATE TABLE IF NOT EXISTS owned_computers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    ${json("hello")},
    driver TEXT NOT NULL,
    ${json("labels")},
    token_sha256 TEXT NOT NULL UNIQUE,
    pairing_id TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    seen_at INTEGER,
    revoked_at INTEGER,
    workspace TEXT NOT NULL,
    person TEXT NOT NULL,
    UNIQUE (workspace, person, id)
  ) STRICT`;

/** The code that pairs one, by its SHA-256 alone: one at a time per person and workspace, good once until expires_at.
 *  `account` and `place`: what the backend calls the person and the workspace, shown at the computer before it pairs. */
export const OWNED_PAIRING_CODES = `CREATE TABLE IF NOT EXISTS owned_pairing_codes (
    workspace TEXT NOT NULL,
    person TEXT NOT NULL,
    id TEXT NOT NULL UNIQUE,
    code_sha256 TEXT NOT NULL UNIQUE,
    expires_at INTEGER NOT NULL,
    account TEXT NOT NULL,
    place TEXT NOT NULL,
    PRIMARY KEY (workspace, person)
  ) STRICT`;

/** Each claim of a run (store.runAttempts, RunAttemptRow): the turn it works and its attempt at it, why the attempt before
 *  was cut (`cause`: drain, crash, lease_lapse, retry; null on a turn's first), why this one let the run go unfinished
 *  (`cut`), its runner, the run's state it took the run from, the first journal entry id it could write
 *  (`journal_from`) and when it claimed. Written in the claim's own transaction, its cut in its release's. Data only:
 *  the usage read (run-usage.ts) splits a run's cost by it; source-project recovery uses the actual claim and journal
 *  boundary to report a terminal attempt with no checkpoint, never to replay work or invent a capture. In STORE_DDL, and
 *  added at a server open to a store an earlier build of this version made, as COMPUTER_INTERVALS is: a claim made before
 *  it has no row. */
export const RUN_ATTEMPTS = `CREATE TABLE IF NOT EXISTS run_attempts (
    run_id TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    turn INTEGER NOT NULL CHECK (turn >= 1),
    attempt INTEGER NOT NULL CHECK (attempt >= 1),
    cause TEXT CHECK (cause IS NULL OR cause IN ('drain', 'crash', 'lease_lapse', 'retry')),
    cut TEXT CHECK (cut IS NULL OR cut IN ('drain', 'lease_lapse', 'retry')),
    runner TEXT NOT NULL,
    from_state TEXT NOT NULL,
    journal_from INTEGER NOT NULL,
    claimed_at INTEGER NOT NULL,
    died TEXT CHECK (died IS NULL OR died IN ('oom-kill', 'signal', 'crash', 'hung', 'gone')),
    fault TEXT CHECK (fault IS NULL OR fault = 'store'),
    version TEXT,
    PRIMARY KEY (run_id, epoch)
  ) STRICT`;
/** How the claim's run process died when its runner handed the run back to be resumed from its journal (store
 *  AttemptDeath, the release's `died`, in the release's transaction); null for every other claim. A claim counts the
 *  run's earlier ones (Claim.deaths) in its own transaction, so a run whose process dies every time ends after
 *  RUN_DEATH_RESUMES across every runner (run-death.ts). In RUN_ATTEMPTS, and added at a server open to a run_attempts
 *  table an earlier build of this version made, nullable, as RUNS_FETCH_GROUP is. A runner writes it at a death's
 *  hand-back and reads it at each claim, so a runner of this build waits for the server that adds it. */
export const RUN_ATTEMPTS_DIED = "ALTER TABLE run_attempts ADD COLUMN died TEXT CHECK (died IS NULL OR died IN ('oom-kill', 'signal', 'crash', 'hung', 'gone'))";
/** Why the claim handed its run back when that was no death (store AttemptFault, the release's `fault`, in the release's
 *  transaction): `store`, the store failed the run's step with a fault a retry can mend (store/fault.ts); null for every
 *  other claim. A claim counts its turn's earlier ones (Claim.storeFaults) with its deaths, so a turn the store keeps
 *  failing ends after RUN_STORE_FAULT_RESUMES across every runner (run-death.ts). Added as RUN_ATTEMPTS_DIED is: in
 *  RUN_ATTEMPTS, and at a server open to a table an earlier build of this version made; a runner of this build waits for
 *  the server that adds it. */
export const RUN_ATTEMPTS_FAULT = "ALTER TABLE run_attempts ADD COLUMN fault TEXT CHECK (fault IS NULL OR fault = 'store')";
/** The claiming runner's build (its runners row's version, the serve package's) when it claimed; null when it had no row
 *  saying one, and on every claim before this column. The claim rule reads it on a run its runner handed back for its
 *  drain (store.ts DRAIN_HAND_BACK_HELD_MS): a runner of the same build, which may be the next one a roll drains, leaves
 *  the run to a runner of another build that is there. Added as RUN_ATTEMPTS_FAULT is: in RUN_ATTEMPTS, and at a server
 *  open to a table an earlier build of this version made; a runner of this build waits for the server that adds it. */
export const RUN_ATTEMPTS_VERSION = "ALTER TABLE run_attempts ADD COLUMN version TEXT";

/** Trusted cumulative usage only. A purge keeps these rows with the run tombstone. */
export const USAGE_CUTS = `CREATE TABLE IF NOT EXISTS usage_cuts (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL CHECK (sequence >= 0),
  body TEXT NOT NULL CHECK (json_valid(body)),
  PRIMARY KEY (run_id, sequence)
) STRICT`;

/** The learning ledger (learn/ledger.ts): one row a run, written by each patch that leaves the run ended (applyRunPatch,
 *  in that patch's transaction) and by a healed cost: who answered it (`path`, null when its end named none), the
 *  revision that ran it, why it was not served alone, the job's own $ and its rounds' look-back, and whether its cost is
 *  known (`cost`). Gone with the run's purge or delete (its cost stays on the run's tombstone). Figures only, no run
 *  text. In STORE_DDL, and made at a server open on a store an earlier build of this version made, which drops the
 *  `epoch` an earlier build kept on it (LEARNING_LEDGER_EPOCH). `workflow_calls`: its learned workflow calls
 *  (LedgerRow.workflowCalls) as JSON, `[]` for none; added where missing at a server open (LEARNING_LEDGER_ADDED), before
 *  the open's backfill records rows (run-patch.ts backfillLedger). */
export const LEARNING_LEDGER = `CREATE TABLE IF NOT EXISTS learning_ledger (
    run_id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    path TEXT CHECK (path IS NULL OR path IN ('agent', 'handed_back', 'workflow', 'replay', 'audit')),
    workflow TEXT,
    digest TEXT,
    not_served TEXT CHECK (not_served IS NULL OR not_served IN ('cost_stop', 'cut')),
    job_usd REAL,
    look_back_usd REAL,
    cost TEXT NOT NULL CHECK (cost IN ('known', 'unknown', 'at_most')),
    workflow_calls TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(workflow_calls))
  ) STRICT`;
/** The columns a learning_ledger an earlier build of this version made lacks, each added at a server open where missing:
 *  its rows' calls none (`[]`) until their run's next end writes them. */
export const LEARNING_LEDGER_ADDED: Readonly<Record<string, string>> = {
  workflow_calls: "ALTER TABLE learning_ledger ADD COLUMN workflow_calls TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(workflow_calls))",
};
export const LEARNING_LEDGER_AGENT = "CREATE INDEX IF NOT EXISTS learning_ledger_agent ON learning_ledger (agent_id)";
/** The agent's rows by path, newest first: what the read before the money rule's window walks (run-patch.ts
 *  BY_HAND_BEFORE), a few rows whatever the agent's history. In STORE_DDL, and made at every server open. */
export const LEARNING_LEDGER_BY_HAND = "CREATE INDEX IF NOT EXISTS learning_ledger_by_hand ON learning_ledger (agent_id, path, started_at, run_id)";
/** The `epoch` version 15 kept on each ledger row (the run's epoch at the end that wrote it), dropped at the server open
 *  that brings the store to 16 (ledgerUpgrade; postgres 0030_learning_ledger_epoch.sql). */
const LEARNING_LEDGER_EPOCH = "ALTER TABLE learning_ledger DROP COLUMN epoch";
/** The rows the ledger's first release (the build with LEARNING_LEDGER_EPOCH) could leave wrong once no reader corrects
 *  them: a row whose end named no path (a run by hand it left null, a shadow that failed first, with no audit spend), one
 *  behind its run's epoch (an end of an earlier runner after it), an unknown cost its run has now, and an audit's shadow
 *  on another path. Their rows and spend rows are deleted, before the epoch is, and the open's backfill records them
 *  again from their runs (run-patch.ts backfillLedger). The same statements as postgres 0030_learning_ledger_epoch.sql. */
const WRONG_LEDGER_ROWS = `SELECT l.run_id FROM learning_ledger l JOIN runs ON runs.id = l.run_id
    WHERE l.path IS NULL OR l.epoch <> runs.epoch OR (l.cost = 'unknown' AND runs.cost_usd IS NOT NULL)
      OR (substr(l.run_id, 1, 6) = 'audit.' AND l.path <> 'audit')`;
export const LEARNING_LEDGER_REPAIR: readonly string[] = [
  `DELETE FROM learning_spend WHERE run_id IN (${WRONG_LEDGER_ROWS})`,
  `DELETE FROM learning_ledger WHERE run_id IN (${WRONG_LEDGER_ROWS})`,
];
/** Version 15 → 16 on SQLite (the server's open, sqlite/store.ts), given the ledger's columns now, after the open's DDL
 *  write (the mark's column, STORE_META_LEDGER_BACKFILLED, among it): where the ledger still has its epoch (one 15 kept),
 *  the rows that release could leave wrong deleted (LEARNING_LEDGER_REPAIR), the mark set back to 0 so the open's
 *  backfill records them again, and the epoch dropped; then the version, in one durable write. A store from 14 or before
 *  has a ledger made at this open, with no epoch: the version alone. */
export function ledgerUpgrade(ledgerColumns: ReadonlySet<string>): readonly string[] {
  return [
    ...(ledgerColumns.has("epoch") ? [...LEARNING_LEDGER_REPAIR, "UPDATE store_meta SET ledger_backfilled = 0 WHERE singleton = 1", LEARNING_LEDGER_EPOCH] : []),
    "UPDATE store_meta SET schema_version = 16 WHERE singleton = 1",
  ];
}
/** Whether every final run not purged has its ledger row (1), which backfillLedger writes once it has recorded the last:
 *  no later open reads the runs again. 0 on a store with runs no server recorded yet. In STORE_DDL, and added at a server
 *  open to a store an earlier build of this version made. */
const LEDGER_BACKFILLED = "ledger_backfilled INTEGER NOT NULL DEFAULT 0 CHECK (ledger_backfilled IN (0, 1))";
export const STORE_META_LEDGER_BACKFILLED = `ALTER TABLE store_meta ADD COLUMN ${LEDGER_BACKFILLED}`;
/** Whether every final run not purged whose learning kept more than one round (a follow-up opened it again) has had its
 *  ledger row recorded again under this build's split (learn/ledger.ts roundsLooked: its job the row less every round's
 *  look-back), which backfillLedger writes once it has recorded the last in a pass that started with no runner of an
 *  earlier build there (RunnerRow.knows) and no run held by a claim taken before the server's open and RUNNER_STALE_MS:
 *  a build before wrote such a row with its job at its first round's figure, and
 *  the row is the journal's, so it is recorded again, never read two ways. 0 on a store no server of this build marked
 *  yet. In STORE_DDL, and added at the server open that brings a store to 18. */
const LEDGER_RERECORDED = "ledger_rerecorded INTEGER NOT NULL DEFAULT 0 CHECK (ledger_rerecorded IN (0, 1))";
export const STORE_META_LEDGER_RERECORDED = `ALTER TABLE store_meta ADD COLUMN ${LEDGER_RERECORDED}`;
/** Each learning cost, by the revision it is for (learn/ledger.ts SpendRow): a compile turn (`round`, the round that asked
 *  it), a check's replay run or an audit's shadow run (round 0, `of_run` the run it audits or whose key paid it), with its
 *  $ (null: unknown). Written with its run's ledger row, replaced whole each time; gone with its run's delete, and with
 *  the purge or delete of its `of_run`; its run's purge takes it, but one with an `of_run`, kept as that run's figure with
 *  no revision named (workflow, digest null: sqlite/store.ts dropLedger). */
export const LEARNING_SPEND = `CREATE TABLE IF NOT EXISTS learning_spend (
    run_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('compile', 'check', 'audit')),
    round INTEGER NOT NULL CHECK (round >= 0),
    agent_id TEXT NOT NULL,
    of_run TEXT,
    workflow TEXT,
    digest TEXT,
    usd REAL,
    at INTEGER NOT NULL,
    PRIMARY KEY (run_id, kind, round)
  ) STRICT`;
export const LEARNING_SPEND_AGENT = "CREATE INDEX IF NOT EXISTS learning_spend_agent ON learning_spend (agent_id)";
export const LEARNING_SPEND_OF_RUN = "CREATE INDEX IF NOT EXISTS learning_spend_of_run ON learning_spend (of_run) WHERE of_run IS NOT NULL";

/** Version 13 → 14 on SQLite (the server's open, sqlite/store.ts), given the runs' and the agents' columns now: when each
 *  run and each agent was purged (null: none was), and the version, in one durable write. */
export function purgeUpgrade(runColumns: ReadonlySet<string>, agentColumns: ReadonlySet<string>): readonly string[] {
  return [
    ...(runColumns.has("purged_at") ? [] : ["ALTER TABLE runs ADD COLUMN purged_at INTEGER"]),
    ...(agentColumns.has("purged_at") ? [] : ["ALTER TABLE agents ADD COLUMN purged_at INTEGER"]),
    "UPDATE store_meta SET schema_version = 14 WHERE singleton = 1",
  ];
}

/** Version 12 → 13 on SQLite (the server's open, sqlite/store.ts), given minted_tokens' columns now: the minting runner,
 *  its incarnation, the machine's run and a refused relay's words on each token's row (none of the rows there has one: the
 *  server's own process minted them, naming no run), the runners (where their relays answer), and the version, in one
 *  durable write. */
export function relayUpgrade(mintedColumns: ReadonlySet<string>): readonly string[] {
  return [
    ...["runner", "incarnation", "run", "refused"].filter((column) => !mintedColumns.has(column)).map((column) => `ALTER TABLE minted_tokens ADD COLUMN ${column} TEXT`),
    RUNNERS,
    "UPDATE store_meta SET schema_version = 13 WHERE singleton = 1",
  ];
}

/** A run's listing on its row (version 12): what a runs list shows of the run, so a list reads rows alone and never builds
 *  a run's view. `list_mark` moves (+1) in the transaction of every write that can change what the run's view shows: its
 *  journal's commits (store/journal/storage.ts), its row's state, claim, cost and end (runs_list_moved), its commands
 *  (commands_list_moved), its learning's rows (learning_list_moved), and its learning run's or audit's own moves
 *  (runs_list_parent). The server rebuilds a listing from the run's view (store-view.ts listingOverStore, run-listing.ts)
 *  and writes it with the mark it read before it built (`listing_mark`), only while list_mark is still that mark: a write
 *  that lands meanwhile keeps the row as it left it (its list_status too), behind (listing_mark < list_mark), and it is
 *  built again: a crash between a write and its listing leaves a row that says
 *  it is behind, never one that says it is current. `listing` is the list item without the parts read when it is listed
 *  (console_url, archived_at), with the secrets it was cut of (a list builds one cut of other secrets again: store-view.ts builtOfNow) and, beside the item, what the same build kept for the Agent Factory's scoped lists (store-view.ts KeptFactory); `list_status` its status, which a status filter reads in SQL; `listing_live` whether a runner
 *  held the run when it was built (its status reads otherwise once that claim runs out); `listing_until` when it goes stale
 *  by the clock alone (an ask that expires, or the retry of a build that withheld the run for a sign-in it could not read
 *  back); `listing_flags` what outside the run it read (LISTING_HELD: learning held for
 *  its owner's OK on its agent's folder; LISTING_KEYED: a failed run's error words, which read the server's keys). */
export const RUN_LISTING_COLUMNS = [
  "list_mark INTEGER NOT NULL DEFAULT 1",
  json("listing", true),
  "list_status TEXT",
  "listing_mark INTEGER NOT NULL DEFAULT 0",
  "listing_live INTEGER NOT NULL DEFAULT 0 CHECK (listing_live IN (0, 1))",
  "listing_until INTEGER",
  "listing_flags INTEGER NOT NULL DEFAULT 0",
] as const;
/** listing_flags: the run's learning holds items for its owner's OK, read as they stand on its agent's folder now. */
export const LISTING_HELD = 1;
/** listing_flags: a failed run's error words, which name a refused key by the server's keys and settings. */
export const LISTING_KEYED = 2;

/** A run's status from its row alone, where its row says it (an end that is no person's stop of an agentic run): the status
 *  its view reads (store-view.ts STATUS_OF), in SQL. Null for any other run, whose listing says it once it is built. */
export const SETTLED_LIST_STATUS = settledListStatus;

/** The listing's indexes and triggers (RUN_LISTING_COLUMNS), after every table they name. A write to a run's row moves its
 *  mark and sets its list_status from the row (SETTLED_LIST_STATUS: a settled run's status, else none until its listing
 *  is built), so a status filter never reads a status the row has left. The parent trigger moves the mark of the run a
 *  learning run grades (learning_proposals.learning_run_id) or an audit's shadow run audits (its id after "audit.",
 *  learn/audit.ts shadowRunId), since each run's view reads those. */
export const RUN_LISTING_DDL: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS runs_listing_behind ON runs (started_at) WHERE listing_mark < list_mark`,
  `CREATE INDEX IF NOT EXISTS runs_listing_live ON runs (started_at) WHERE listing_live = 1`,
  `CREATE INDEX IF NOT EXISTS runs_listing_until ON runs (listing_until) WHERE listing_until IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS runs_by_list_status ON runs (list_status, started_at)`,
  `CREATE INDEX IF NOT EXISTS runs_listing_flagged ON runs (agent_id) WHERE listing_flags <> 0`,
  `CREATE INDEX IF NOT EXISTS learning_proposals_by_learning_run ON learning_proposals (learning_run_id) WHERE learning_run_id IS NOT NULL`,
  `CREATE TRIGGER IF NOT EXISTS runs_list_moved AFTER UPDATE OF state, epoch, runner, cost_usd, cost_upper_bound, metrics, summary, outcome, imported_from, sign_in_handed, labels, ended_at ON runs
    BEGIN
      UPDATE runs SET list_mark = list_mark + 1, list_status = ${SETTLED_LIST_STATUS} WHERE id = NEW.id;
    END`,
  `CREATE TRIGGER IF NOT EXISTS runs_list_parent AFTER UPDATE OF list_mark ON runs
    WHEN substr(NEW.id, 1, 6) = 'audit.' OR EXISTS (SELECT 1 FROM learning_proposals WHERE learning_run_id = NEW.id)
    BEGIN
      UPDATE runs SET list_mark = list_mark + 1
        WHERE (substr(NEW.id, 1, 6) = 'audit.' AND id = substr(NEW.id, 7)) OR id IN (SELECT run_id FROM learning_proposals WHERE learning_run_id = NEW.id);
    END`,
  `CREATE TRIGGER IF NOT EXISTS commands_list_moved AFTER INSERT ON commands
    BEGIN
      UPDATE runs SET list_mark = list_mark + 1 WHERE id = NEW.run_id;
    END`,
  `CREATE TRIGGER IF NOT EXISTS commands_list_settled AFTER UPDATE OF taken_at, refused ON commands
    BEGIN
      UPDATE runs SET list_mark = list_mark + 1 WHERE id = NEW.run_id;
    END`,
  `CREATE TRIGGER IF NOT EXISTS learning_list_moved AFTER INSERT ON learning_proposals
    BEGIN
      UPDATE runs SET list_mark = list_mark + 1 WHERE id = NEW.run_id;
    END`,
  `CREATE TRIGGER IF NOT EXISTS learning_list_changed AFTER UPDATE ON learning_proposals
    BEGIN
      UPDATE runs SET list_mark = list_mark + 1 WHERE id = NEW.run_id;
    END`,
];

/** Version 11 → 12 on SQLite (the server's open, sqlite/store.ts), given the runs table's columns now: the listing's columns
 *  it lacks, its indexes and triggers, every settled run's status from its row (SETTLED_LIST_STATUS), and the version, in
 *  one durable write. Every run starts behind (listing_mark 0 < list_mark 1): the server's lister builds each listing in
 *  the background, the runs no runner holds first. */
export function listingUpgrade(runColumns: ReadonlySet<string>): readonly string[] {
  return [
    ...RUN_LISTING_COLUMNS.filter((column) => !runColumns.has(column.split(" ")[0]!)).map((column) => `ALTER TABLE runs ADD COLUMN ${column}`),
    ...RUN_LISTING_DDL,
    `UPDATE runs SET list_status = ${SETTLED_LIST_STATUS}`,
    "UPDATE store_meta SET schema_version = 12 WHERE singleton = 1",
  ];
}

export const TOOL_ADMISSION: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS tool_intents (
  run_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  PRIMARY KEY (run_id, turn_id, call_id),
  UNIQUE (run_id, turn_id, group_id, ordinal)
)`,
  `CREATE TABLE IF NOT EXISTS tool_decisions (
  run_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  decision_id TEXT NOT NULL,
  candidate TEXT NOT NULL,
  decision TEXT,
  state TEXT NOT NULL,
  PRIMARY KEY (run_id, turn_id, group_id, generation),
  UNIQUE (run_id, turn_id, decision_id)
)`,
  `CREATE TABLE IF NOT EXISTS tool_outcomes (
  run_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  record_id TEXT NOT NULL,
  event TEXT NOT NULL,
  acknowledged INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (run_id, turn_id, call_id, sequence),
  UNIQUE (run_id, turn_id, call_id, record_id)
)`,
];

export const STORE_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS store_meta (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    schema_version INTEGER NOT NULL,
    flushes INTEGER NOT NULL DEFAULT 0,
    ${LEDGER_BACKFILLED},
    ${LEDGER_RERECORDED}
  ) STRICT`,

  // Agents and their revisions. A revision made from a template keeps its package: {name, version (SemVer), source
  // builtin|git, ref, sha, parameters}.
  // `external_ref`: when the agent mirrors one owned by another system, its reference there, "<source>:<kind>:<id>" (e.g.
  // "grep:expert:42"), unique across agents. The agent is written on the first run that names it and is read-only from here;
  // null for an agent created here.
  `CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    current_revision TEXT,
    created_at INTEGER NOT NULL,
    archived_at INTEGER,
    external_ref TEXT,
    -- When the agent was purged (DELETE /agents/{id} of an archived agent made here): its row is then a tombstone, its
    -- name, description and revisions' content blanked, kept for its runs' tombstones and their cost. Null: not purged.
    purged_at INTEGER,
    -- WORKSPACE_ADDED.
    workspace TEXT
  ) STRICT`,
  `CREATE UNIQUE INDEX IF NOT EXISTS agents_external ON agents (external_ref) WHERE external_ref IS NOT NULL`,
  // A revision's skills (the P4 fold of the old agent store's skill table): the revision's own skill files, a JSON object
  // keyed by the skill's path under `.agents/skills/` to its text. The body's `skills` map keeps the path to the text's
  // SHA-256 (so two revisions with the same files are one body, and a view can show each file's size), and this column
  // holds the texts themselves, on the revision's own row rather than a shared, content-addressed table: a revision is
  // read and copied whole with its files. Null is none (a revision with no skills).
  // `parent_id`: the revision that was the agent's current one when this revision was committed (null for its first), kept
  // for the v2 revisions view. `note`: the optional note a revision was committed with (the v2 note), null for none.
  // `mcp_pin`: the MCP tools the revision grants, as their servers listed them when it was saved (mcp-gateway.ts McpPin:
  // per server its URL then, the granted tools, their prices), which every run of it calls; null when it grants none.
  // `monid_pin`: its monid endpoints as monid listed them when it was saved (agent-body.ts MonidPinBody); null for none.
  `CREATE TABLE IF NOT EXISTS revisions (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents (id),
    parent_id TEXT REFERENCES revisions (id),
    kind TEXT NOT NULL CHECK (kind IN ('agentic', 'workflow')),
    ${json("body")},
    ${json("skills", true)},
    ${json("package", true)},
    note TEXT,
    external_version TEXT,
    created_at INTEGER NOT NULL,
    ${json("mcp_pin", true)},
    ${json("monid_pin", true)}
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS revisions_by_agent ON revisions (agent_id, created_at)`,
  // `external_version`: for a revision of an externally owned agent, the version it maps there (one revision per version),
  // unique per agent; null for a revision committed here.
  `CREATE UNIQUE INDEX IF NOT EXISTS revisions_external_version ON revisions (agent_id, external_version) WHERE external_version IS NOT NULL`,

  // Runs: a parked run holds no claim (its runner flushed and released it); it is claimable again when a command row lands
  // or wake_at passes.
  `CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents (id),
    revision_id TEXT NOT NULL REFERENCES revisions (id),
    state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'parked', 'ended', 'stopped', 'failed')),
    epoch INTEGER NOT NULL DEFAULT 0,
    runner TEXT,
    claimed_until INTEGER,
    wake_at INTEGER,
    backoff_until INTEGER,
    cost_usd REAL,
    ${COST_UPPER_BOUND},
    ${json("metrics", true)},
    summary TEXT,
    -- How the run ended beside its state (RunOutcome). An ended run: 'escalated' (it finished its work and waits for a
    -- person, which v2 reads as completed with a review) or 'completed'; null is a plain completion. A stopped run:
    -- 'stopped' when a person stopped it (its turn is over, not the run: a message reopens it) or 'cancelled' (over for
    -- good). A failed run says so in its state and needs none. Written in the run's end commit (RunPatch.outcome).
    outcome TEXT CHECK (outcome IS NULL OR outcome IN ('completed', 'escalated', 'stopped', 'cancelled')),
    -- When the run itself was archived (its agent's archive is the agent row's): hidden from the default lists, kept.
    archived_at INTEGER,
    -- The session an imported run came from ({source, session}), written by Store.importRun; null for a run started here.
    ${json("imported_from", true)},
    -- The SHA-256 hashes (a JSON array) of the browser sign-in pointers handed to this run at its launch, never the
    -- pointers themselves. Written once with the queued run (runs.create). While the run is running, a sign-in whose
    -- pointer hashes to one of these is in use by it, so forgetting it is refused (sign-ins-store.ts), and its served
    -- output is redacted by every handed pointer. Null when the run was handed none.
    ${json("sign_in_handed", true)},
    -- When the run last left 'running' (parked or ended): a Browserbase sign-in it held keeps its save lease for the
    -- settle window after this (the context is still being written back), so a run that binds within it does not save over
    -- the write-back (sign-ins-store.ts / runs.update's save decision). Null until it first leaves running. Other vendors
    -- free the lease the instant it leaves running (no settle window), so this is read only with one.
    left_running_at INTEGER,
    -- The caller's labels (RunLabels): a JSON object of strings, set once with the queued run (runs.create), opaque to the
    -- server and only filtered on (runs.list). Null when it was given none. Added at a server open to a store an earlier
    -- build of this version made (RUNS_LABELS), its runs reading as given none.
    ${json("labels", true)},
    -- The disk the run's launch named as its own (RunRow.disk: a customer's Archil disk, by its id), set once with the queued
    -- run from its launch body; null for the default disk's. Learning reads an agent's runs on one disk alone. Version 15
    -- (diskUpgrade): added then and written from each run's launch. A purge keeps it on the run's tombstone.
    disk TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    -- The run's listing (RUN_LISTING_COLUMNS): what a runs list shows of it, kept on its row so a list reads rows alone.
    ${RUN_LISTING_COLUMNS.join(",\n    ")},
    -- When the run was purged (DELETE /runs/{id}, Runs.purge): its row is then a tombstone, every record of what it was
    -- given or did gone and its cost kept, which no list shows and every total still sums. Null: not purged.
    purged_at INTEGER,
    -- WORKSPACE_ADDED.
    workspace TEXT,
    -- RUNS_FETCH_GROUP: the fetch group its start named, which its web_fetch reads are counted under; scopes nothing.
    fetch_group TEXT
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS runs_by_agent ON runs (agent_id, started_at)`,
  `CREATE INDEX IF NOT EXISTS runs_by_revision ON runs (revision_id, started_at)`,
  `CREATE INDEX IF NOT EXISTS runs_claimable ON runs (state, started_at)`,
  // The run-change feed (Runs.changedSince): a row for each run reaching a final state or let go by its runner (parked, or
  // running with no runner), written by the trigger below in the transaction of the write that made it, so no writer of a
  // run's state or runner can miss it and none lands without its write. `seq` numbers them in commit order (one writer).
  `CREATE TABLE IF NOT EXISTS run_changes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    state TEXT NOT NULL,
    ended_at INTEGER,
    epoch INTEGER NOT NULL,
    runner TEXT
  ) STRICT`,
  // A change is a move of the state or the runner into a final state, parked, or running with none: a fence's touch of
  // the row (epoch = epoch), a claim, a renew and a cost or summary write are none.
  `CREATE TRIGGER IF NOT EXISTS runs_changed AFTER UPDATE OF state, runner ON runs
    WHEN (OLD.state IS NOT NEW.state OR OLD.runner IS NOT NEW.runner)
      AND (NEW.state IN ('ended', 'stopped', 'failed', 'parked') OR (NEW.state = 'running' AND NEW.runner IS NULL))
    BEGIN
      INSERT INTO run_changes (run_id, state, ended_at, epoch, runner) VALUES (NEW.id, NEW.state, NEW.ended_at, NEW.epoch, NEW.runner);
    END`,
  // One run per imported session: Store.importRun is refused a session it already imported (as the old store's
  // UNIQUE (source, session) did).
  `CREATE UNIQUE INDEX IF NOT EXISTS runs_import ON runs (json_extract(imported_from, '$.source'), json_extract(imported_from, '$.session')) WHERE imported_from IS NOT NULL`,

  // Commands the server writes for a run, taken (or refused, with why) by its runner.
  `CREATE TABLE IF NOT EXISTS commands (
    id INTEGER PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs (id),
    kind TEXT NOT NULL,
    ${json("body")},
    created_at INTEGER NOT NULL,
    taken_at INTEGER,
    refused TEXT,
    tries INTEGER NOT NULL DEFAULT 0,
    ${json("answer", true)}
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS commands_by_run ON commands (run_id, id)`,
  `CREATE INDEX IF NOT EXISTS commands_untaken ON commands (run_id) WHERE taken_at IS NULL`,
  COMMANDS_ONE_ANSWER,

  // An API call's answer kept under its idempotency key, per scope.
  `CREATE TABLE IF NOT EXISTS idempotency (
    scope TEXT NOT NULL,
    key TEXT NOT NULL,
    ${json("response")},
    at INTEGER NOT NULL,
    PRIMARY KEY (scope, key)
  ) STRICT`,

  // The origin key a run was started under (a create's idempotency key, or a trigger's firing key): the run it started and
  // the fingerprint of what was asked then, so a retry under the same key finds that run (runOfOrigin) and tells itself
  // from another request under the same key. Written in the run's own transaction (runs.create), so the link holds even
  // when the server went down before its answer was stored (the kept response is written later, and separately).
  `CREATE TABLE IF NOT EXISTS run_origins (
    key TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs (id),
    fingerprint TEXT,
    created_at INTEGER NOT NULL
  ) STRICT`,

  // Triggers (module E's), their scopes (rows only while enabled), firings, conversations and adapter settings. A trigger's
  // firings are one table: its history (shown 1, the newest HISTORY_KEPT), the due queue, and the keys kept only for their
  // day (shown 0: a run now's or a delivery's, an ignored delivery's included). A due firing keeps its next try in
  // retry_at under the engine's one backoff table, or waits for its trigger's room (waits_on: what it waits behind, a run's
  // id, or a firing's key while the trigger has no run yet and a firing its launch hook's host took, or one mid-hand,
  // holds the room). retry_at also keeps a sent firing's start_by: the time until which that host may start its run.
  // max_active_runs: the most of the trigger's runs in progress (started and not yet ended, a JOIN on runs, or a sent
  // firing with no run inside its start_by), none past it.
  `CREATE TABLE IF NOT EXISTS triggers (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents (id),
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    ${json("source")},
    ${json("target")},
    next_at INTEGER,
    last_run_id TEXT REFERENCES runs (id) ON DELETE SET NULL,
    catchup_window_s INTEGER,
    failures_in_a_row INTEGER NOT NULL DEFAULT 0,
    ${json("disabled", true)},
    max_active_runs INTEGER CHECK (max_active_runs IS NULL OR max_active_runs BETWEEN 1 AND 100),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    -- The template package whose apply made or last kept the trigger (TriggerRow.templateId), null for one a person made:
    -- a template update removes only triggers marked with its own package. Written by the apply alone; a move to another
    -- agent clears it. Added at a server open to a store an earlier build of this version made (TRIGGERS_TEMPLATE_ID).
    template_id TEXT,
    UNIQUE (agent_id, name)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS triggers_due ON triggers (enabled, next_at)`,
  `CREATE TABLE IF NOT EXISTS trigger_scopes (
    kind TEXT NOT NULL,
    scope TEXT NOT NULL,
    trigger_id TEXT NOT NULL REFERENCES triggers (id) ON DELETE CASCADE,
    PRIMARY KEY (kind, scope)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS trigger_firings (
    trigger_id TEXT NOT NULL REFERENCES triggers (id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    by TEXT,
    nominal_at INTEGER,
    status TEXT NOT NULL CHECK (status IN ('due', 'started', 'sent', 'skipped', 'failed', 'missed', 'ignored')),
    at INTEGER NOT NULL,
    run_id TEXT REFERENCES runs (id) ON DELETE SET NULL,
    reason TEXT,
    ${json("error", true)},
    count INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER,
    notified INTEGER,
    catch_up INTEGER,
    paused INTEGER,
    payload TEXT,
    ${json("attrs", true)},
    shown INTEGER,
    waits_on TEXT,
    -- What the launch hook told the host of the firing's run (FiringRow.hooked): the lowest cap any hand of it told, so
    -- the host's start never runs past it. Added at a server open to a store an earlier build of this version made
    -- (TRIGGER_FIRINGS_HOOKED).
    ${json("hooked", true)},
    PRIMARY KEY (trigger_id, key)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS trigger_firings_retry ON trigger_firings (status, retry_at)`,
  `CREATE INDEX IF NOT EXISTS trigger_firings_recent ON trigger_firings (trigger_id, at DESC)`,
  `CREATE TABLE IF NOT EXISTS trigger_conversations (
    trigger_id TEXT NOT NULL REFERENCES triggers (id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    run_id TEXT REFERENCES runs (id),
    -- The key of the firing opening the conversation, whose run has not started (ConversationRow.opener). Added at a
    -- server open to a store an earlier build of this version made (TRIGGER_CONVERSATIONS_OPENER).
    opener TEXT,
    created_at INTEGER NOT NULL,
    last_at INTEGER NOT NULL,
    PRIMARY KEY (trigger_id, key)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS trigger_settings (
    adapter TEXT NOT NULL,
    scope TEXT NOT NULL,
    field TEXT NOT NULL,
    sealed TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (adapter, scope, field)
  ) STRICT`,

  // The channel outbox (a post a run's moment owes a channel) and the told ledger (what a channel was told of a run).
  `CREATE TABLE IF NOT EXISTS channel_posts (
    id TEXT PRIMARY KEY,
    channel TEXT NOT NULL,
    conversation TEXT,
    run_id TEXT REFERENCES runs (id),
    wait TEXT,
    moment TEXT NOT NULL,
    ${json("body")},
    attempts INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL,
    claimed_until INTEGER,
    claim TEXT,
    state TEXT NOT NULL CHECK (state IN ('queued', 'sending', 'sent', 'dropped')),
    reason TEXT,
    created_at INTEGER NOT NULL
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS channel_posts_due ON channel_posts (state, next_at)`,
  `CREATE INDEX IF NOT EXISTS channel_posts_by_run ON channel_posts (run_id)`,
  `CREATE TABLE IF NOT EXISTS channel_told (
    channel TEXT NOT NULL,
    run_id TEXT NOT NULL REFERENCES runs (id),
    marker TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (channel, run_id, marker)
  ) STRICT`,
  // Each try of a channel's post (the outbound webhook's deliveries log): kept to the newest few per channel, each once by
  // its try's id.
  `CREATE TABLE IF NOT EXISTS channel_attempts (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    try_id TEXT NOT NULL UNIQUE,
    channel TEXT NOT NULL,
    post_id TEXT NOT NULL,
    moment TEXT NOT NULL,
    at INTEGER NOT NULL,
    status_code INTEGER,
    latency_ms INTEGER NOT NULL,
    error TEXT,
    retry_at INTEGER,
    redelivery INTEGER NOT NULL CHECK (redelivery IN (0, 1))
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS channel_attempts_by_channel ON channel_attempts (channel, seq)`,

  // A code review's ledger, per head and firing.
  `CREATE TABLE IF NOT EXISTS review_ledger (
    repo TEXT NOT NULL,
    pr INTEGER NOT NULL,
    head_sha TEXT NOT NULL,
    firing_key TEXT NOT NULL DEFAULT '',
    review_id TEXT,
    summary_comment_id TEXT,
    ${json("findings", true)},
    at INTEGER NOT NULL,
    PRIMARY KEY (repo, pr, head_sha, firing_key)
  ) STRICT`,

  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    ${json("value")},
    connector_id TEXT,
    updated_at INTEGER NOT NULL
  ) STRICT`,
  NATIVE_COMMANDS_INDEX,
  `CREATE TABLE IF NOT EXISTS sealed_keys (
    name TEXT PRIMARY KEY,
    sealed BLOB NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT`,
  // The computer ledger: a provider whose sessions carry no labels of their own (a phone provider's) keeps ours here, by
  // its session id (the run, the claim's epoch...), so its list, an attach by labels and the janitor outlive a restart.
  // detail is the rest of the provider's entry for the session, as it gave it (a phone's image and deadline).
  `CREATE TABLE IF NOT EXISTS computer_ledger (
    provider TEXT NOT NULL,
    session_id TEXT NOT NULL,
    ${json("labels")},
    ${json("detail")},
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (provider, session_id)
  ) STRICT`,
  // A person's own machine paired with this server (spec/computer/attach.md): its driver dials the attach socket with the
  // token pairing gave it, of which only the SHA-256 is kept (hex). `hello`: the driver's hello at pairing, what it paired
  // as; `driver`: the build its last hello named. `seen_at`: its last socket's hello; `revoked_at`: when it was removed,
  // after which its token dials no more (the row stays, so a run that names it is told it was removed).
  `CREATE TABLE IF NOT EXISTS paired_computers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    ${json("hello")},
    driver TEXT NOT NULL,
    ${json("labels")},
    token_sha256 TEXT NOT NULL UNIQUE,
    pairing_id TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    seen_at INTEGER,
    revoked_at INTEGER
  ) STRICT`,
  // A pairing code, by its SHA-256 alone (hex): good once, until expires_at. A used one is deleted as it pairs. `id` names
  // the pairing (not the code): the console that made it reads it back on the computer the code made (paired_computers.pairing_id).
  `CREATE TABLE IF NOT EXISTS pairing_codes (
    id TEXT NOT NULL UNIQUE,
    code_sha256 TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS learning (
    agent_id TEXT NOT NULL REFERENCES agents (id),
    key TEXT NOT NULL,
    ${json("value")},
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (agent_id, key)
  ) STRICT`,
  ...LEARNING_ROWS,
  IMPORTED_TEMPLATES,
  ...IMPORTED_TEMPLATES_KEYS,
  ...WORKSPACE_INDEXES,
  MINTED_TOKENS,
  RUNNERS,
  HAND_BACKS,
  HAND_BACKS_AT,
  HAND_BACKS_RUN,
  AGENT_ATTACHES,
  AGENT_PANES,
  AGENT_NAMED_PANES,
  TRIGGER_HOLDS,
  ...TASK_COMPUTERS,
  OWNED_COMPUTERS,
  OWNED_PAIRING_CODES,
  COMPUTER_INTERVALS,
  COMPUTER_INTERVALS_RUN,
  COMPUTER_OWED,
  ...COMPUTER_LEASES,
  ...TOOL_ADMISSION,
  RUN_ATTEMPTS,
  USAGE_CUTS,
  LEARNING_LEDGER,
  LEARNING_LEDGER_AGENT,
  LEARNING_LEDGER_BY_HAND,
  LEARNING_SPEND,
  LEARNING_SPEND_AGENT,
  LEARNING_SPEND_OF_RUN,

  // An agent's saved browser sign-ins (design 2.1, the browser sign-in rules): one live row per agent and browser provider, its
  // pointer (the vendor's context or profile id) sealed with the store's one rule (store/seal.ts, AAD
  // sign_ins|<agent>:<provider>|pointer), which the store never opens. The owner sees its name ("default") and saved_at,
  // never the pointer, and no run's tools ever do. Forgetting a sign-in moves its sealed pointer, byte for byte so it
  // still opens, into a tombstone row (sign_in_tombstones), kept only so a server started later can still cut it from
  // what a run it was handed shows and from what its agent learned; every one is kept, never pruned.
  `CREATE TABLE IF NOT EXISTS sign_ins (
    agent_id TEXT NOT NULL REFERENCES agents (id),
    provider TEXT NOT NULL,
    name TEXT NOT NULL,
    pointer_sealed BLOB NOT NULL,
    saved_at INTEGER NOT NULL,
    -- This save's number: 1 at the first save, one more on every save since. A verify is guarded by it, never by saved_at,
    -- which two saves in one millisecond share (store.signIns.verify's ifSave).
    save INTEGER NOT NULL DEFAULT 1 CHECK (save >= 1),
    -- When a run that held this sign-in last verified it (saved a live session back to the vendor): the v2 view's
    -- verified_at. Null when the owner just saved it and no run has verified it since (a fresh save clears it). Written by
    -- the run path (store.signIns.verify) at a run's save, read by the view bridge (sign-ins-store.ts).
    verified_at INTEGER,
    PRIMARY KEY (agent_id, provider)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS sign_in_tombstones (
    id INTEGER PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents (id),
    provider TEXT NOT NULL,
    pointer_sealed BLOB NOT NULL,
    forgotten_at INTEGER NOT NULL
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS sign_in_tombstones_by_agent ON sign_in_tombstones (agent_id, id)`,

  // The MCP registry: one row per saved server (its listed tools with each one's grantable and meta reason, the owner's
  // prices, and the credential, a bearer, headers or the OAuth token set and client, sealed). A sign-in in flight (10 min).
  // A run's pin: written once in its first claim's commit, never rewritten.
  `CREATE TABLE IF NOT EXISTS mcp_servers (
    name TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    auth TEXT NOT NULL,
    protocol TEXT,
    ${json("tools")},
    ${json("prices")},
    -- The remote server's reported info and its instructions, as it gave them: untrusted, bounded at save (mcp-store.ts).
    ${json("server_info", true)},
    instructions TEXT,
    sealed BLOB,
    refresh_holder TEXT,
    refresh_until INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    -- When the tools were last listed: a refresh moves this, not updated_at, so a refresh is not read as an owner edit.
    listed_at INTEGER,
    -- When the sealed credential was last set: a save with a new credential or an OAuth sign-in moves it. A save that
    -- keeps the sealed one, a refresh of the tools, and a token refresh (the server keeping the sign-in) leave it.
    -- Null with no credential.
    credential_changed_at INTEGER,
    -- When the sealed credential's access token runs out, on the store's own clock: stamped when the credential is
    -- written (a save, a token refresh) as the store's now plus the writer's measure of the token's remaining life, so a
    -- claim on any machine judges the token by the store's clock (McpServerRow.tokenLeftMs). Null when the writer gave no
    -- measure (no token set, or a writer that has none).
    token_until INTEGER
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS mcp_oauth_pending (
    state TEXT PRIMARY KEY,
    server TEXT NOT NULL,
    -- The sign-in's secret parts, the PKCE verifier and the OAuth client (with its secret), sealed together (store/seal.ts,
    -- AAD mcp_oauth_pending|<state>|sealed): bytes the store never opens, so no sign-in secret is ever in the clear here.
    sealed BLOB NOT NULL,
    -- The sign-in's non-secret working state the callback rebuilds (url, was, scope, kind, discovery, resource): no secret.
    ${json("working", true)},
    expires_at INTEGER NOT NULL
  ) STRICT`,

  // A run's launch record: the one body the server writes when it starts a run (start = INSERT run), read by the runner at
  // its claim to build the run's spec. It replaces the per-run serve.json the old per-run process read: one row per run,
  // written in the same transaction as the queued run, never after. `body` is the launch JSON (run-launch.ts: the first
  // input, title, place, effort, cap, and the trigger and origin that started it); `sealed` holds any secret sealed with
  // the server's key outside the store (AAD run_launch|<run_id>|sealed), or null when the launch holds none. `census` is
  // null until an end erases what the launch holds; then where in the run's files they sat when that end erased them
  // (run-census.ts), never the secrets, or "unscanned" when it erased them with no census made under them (store.ts
  // CENSUS_UNSCANNED).
  `CREATE TABLE IF NOT EXISTS run_launch (
    run_id TEXT PRIMARY KEY REFERENCES runs (id),
    ${json("body")},
    sealed BLOB,
    ${json("census", true)},
    created_at INTEGER NOT NULL
  ) STRICT`,

  // A running run's live view (the tool it runs now, its partial text): one row, outside the journal, overwritten in place
  // by its runner's tick and dropped at its end.
  `CREATE TABLE IF NOT EXISTS run_live (
    run_id TEXT PRIMARY KEY REFERENCES runs (id),
    ${json("state")},
    updated_at INTEGER NOT NULL
  ) STRICT`,

  // A run's computer sessions' viewer hand-overs (store.liveViewers, browser-live.ts): one row per run, computer kind
  // (browser, desktop, phone) and session tag, the viewer token sealed (sealedAt.liveViewer), written under the claim of
  // `runner` at `epoch`. Gone with the run's end, a take or reclaim at a newer epoch, and the run. The predecessor table
  // browser_viewers is dropped at a server's open (sqlite/store.ts): its rows are ephemeral, so none migrate.
  `CREATE TABLE IF NOT EXISTS computer_viewers (
    run_id TEXT NOT NULL REFERENCES runs ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('browser', 'desktop', 'phone')),
    tag TEXT NOT NULL,
    port INTEGER NOT NULL,
    viewer_id TEXT NOT NULL,
    sealed BLOB NOT NULL,
    at INTEGER NOT NULL,
    runner TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    host TEXT,
    PRIMARY KEY (run_id, kind, tag)
  ) STRICT`,

  // Learning on the runner: what a run's end-of-run turn kept (the turn it asked and answered, and the proposal checked from
  // it), written in the same commit as the run's end, beside the learning run that grades and merges it (learning_run_id,
  // none for a learning dropped before it was proposed). One row a round: a run's first end is round 1, and each end
  // after a follow-up opened it again is the next. Read by the learning routes (the pre-merge view), by the learning run,
  // and by the reader of a run's learning end (store-reads/learning.ts), which reads the newest round.
  `CREATE TABLE IF NOT EXISTS learning_proposals (
    run_id TEXT NOT NULL REFERENCES runs (id),
    round INTEGER NOT NULL CHECK (round >= 1),
    agent_id TEXT NOT NULL REFERENCES agents (id),
    ${json("turn")},
    ${json("proposal")},
    learning_run_id TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (run_id, round)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS learning_proposals_by_agent ON learning_proposals (agent_id, created_at DESC)`,
  ...RUN_LISTING_DDL,
];

/** pi-durable's journal tables (its SqliteStorage schema, version 2, the `sleeping` task status included; MIT, see NOTICE),
 *  every one keyed by (run_id, …) with run_id leading its indexes, so one run's scans read only its rows and two runs never
 *  share an id, a seq or a document address. store/journal's RunStorage (module A2) writes them. */
export const PI_TABLE = {
  metadata: "pi_metadata",
  recordIds: "pi_record_ids",
  conversations: "pi_conversations",
  entries: "pi_entries",
  tasks: "pi_tasks",
  submissions: "pi_submissions",
  documents: "pi_documents",
  documentRevisions: "pi_document_revisions",
  commitWrites: "pi_commit_writes",
} as const;
export const PI_TABLES = ["pi_record_ids", "pi_metadata", "pi_conversations", "pi_entries", "pi_tasks", "pi_submissions", "pi_documents", "pi_document_revisions", "pi_commit_writes"] as const;

const P = PI_TABLE;
export const PI_DDL: readonly string[] = [
  // One row per run: the run's own id and seq namespaces. next_id is TEXT, as pi's: node:sqlite refuses INTEGER results
  // outside JavaScript's safe range.
  `CREATE TABLE IF NOT EXISTS ${P.metadata} (
    run_id TEXT PRIMARY KEY,
    next_id TEXT NOT NULL,
    next_seq INTEGER NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS ${P.recordIds} (
    run_id TEXT NOT NULL,
    id INTEGER NOT NULL,
    record_type TEXT NOT NULL CHECK (record_type IN ('conversation', 'entry', 'task', 'submission', 'document')),
    PRIMARY KEY (run_id, id)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS ${P.conversations} (
    run_id TEXT NOT NULL,
    id INTEGER NOT NULL,
    owner_conversation_id INTEGER,
    owner_task_id INTEGER,
    record TEXT NOT NULL CHECK (json_valid(record)),
    PRIMARY KEY (run_id, id)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS pi_conversations_by_owner_conversation ON ${P.conversations} (run_id, owner_conversation_id, id)`,
  `CREATE INDEX IF NOT EXISTS pi_conversations_by_owner_task ON ${P.conversations} (run_id, owner_task_id, id)`,
  `CREATE TABLE IF NOT EXISTS ${P.entries} (
    run_id TEXT NOT NULL,
    id INTEGER NOT NULL,
    conversation_id INTEGER NOT NULL,
    head INTEGER,
    commit_seq INTEGER NOT NULL,
    record TEXT NOT NULL CHECK (json_valid(record)),
    PRIMARY KEY (run_id, id)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS pi_entries_by_conversation ON ${P.entries} (run_id, conversation_id, id DESC)`,
  `CREATE INDEX IF NOT EXISTS pi_entry_heads_by_conversation ON ${P.entries} (run_id, conversation_id, id DESC) WHERE head IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS ${P.tasks} (
    run_id TEXT NOT NULL,
    id INTEGER NOT NULL,
    conversation_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'waiting', 'sleeping', 'completing', 'terminal')),
    abort_requested INTEGER NOT NULL CHECK (abort_requested IN (0, 1)),
    background INTEGER NOT NULL CHECK (background IN (0, 1)),
    seq INTEGER NOT NULL,
    record TEXT NOT NULL CHECK (json_valid(record)),
    PRIMARY KEY (run_id, id)
  ) STRICT`,
  // seq: the commit that last wrote the row (the live view reads a run commit by commit, journal.commitsAfter).
  `CREATE INDEX IF NOT EXISTS pi_tasks_by_seq ON ${P.tasks} (run_id, seq)`,
  `CREATE INDEX IF NOT EXISTS pi_tasks_by_status ON ${P.tasks} (run_id, status, id)`,
  `CREATE INDEX IF NOT EXISTS pi_tasks_by_conversation ON ${P.tasks} (run_id, conversation_id, id)`,
  `CREATE INDEX IF NOT EXISTS pi_tasks_by_kind ON ${P.tasks} (run_id, kind, id)`,
  `CREATE INDEX IF NOT EXISTS pi_tasks_by_abort_requested ON ${P.tasks} (run_id, abort_requested, id)`,
  `CREATE INDEX IF NOT EXISTS pi_tasks_by_background ON ${P.tasks} (run_id, background, id)`,
  `CREATE TABLE IF NOT EXISTS ${P.submissions} (
    run_id TEXT NOT NULL,
    id INTEGER NOT NULL,
    conversation_id INTEGER NOT NULL,
    request_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('queued', 'placed', 'done', 'unanswered')),
    seq INTEGER NOT NULL,
    record TEXT NOT NULL CHECK (json_valid(record)),
    PRIMARY KEY (run_id, id)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS pi_submissions_by_seq ON ${P.submissions} (run_id, seq)`,
  `CREATE INDEX IF NOT EXISTS pi_submissions_by_request ON ${P.submissions} (run_id, conversation_id, request_id)`,
  `CREATE INDEX IF NOT EXISTS pi_submissions_by_conversation ON ${P.submissions} (run_id, conversation_id, id)`,
  `CREATE INDEX IF NOT EXISTS pi_submissions_by_status ON ${P.submissions} (run_id, status, id)`,
  `CREATE TABLE IF NOT EXISTS ${P.documents} (
    run_id TEXT NOT NULL,
    id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    family INTEGER NOT NULL CHECK (family IN (0, 1)),
    key_value TEXT NOT NULL,
    scope_kind TEXT NOT NULL CHECK (scope_kind IN ('session', 'conversation', 'task')),
    owner_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    retired_at INTEGER,
    record TEXT NOT NULL CHECK (json_valid(record)),
    PRIMARY KEY (run_id, id)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS pi_documents_by_address
    ON ${P.documents} (run_id, kind, scope_kind, owner_id, family, key_value, created_at DESC, retired_at)`,
  `CREATE INDEX IF NOT EXISTS pi_documents_by_scope ON ${P.documents} (run_id, scope_kind, owner_id, id)`,
  `CREATE INDEX IF NOT EXISTS pi_documents_by_scope_kind ON ${P.documents} (run_id, scope_kind, owner_id, kind, id)`,
  `CREATE TABLE IF NOT EXISTS ${P.documentRevisions} (
    run_id TEXT NOT NULL,
    document_id INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('base', 'delta')),
    version INTEGER NOT NULL,
    content TEXT NOT NULL CHECK (json_valid(content)),
    PRIMARY KEY (run_id, document_id, seq)
  ) STRICT`,
  `CREATE INDEX IF NOT EXISTS pi_document_revisions_by_kind ON ${P.documentRevisions} (run_id, document_id, kind, seq DESC)`,
  // Each commit's own writes of the rows pi keeps only as they are now (a task, a submission, a document that keeps only
  // its latest value), as that commit wrote them, in its own transaction: journal.commitsAfter reads a run commit by
  // commit, so a replay equals the live view. Kept with the run (never pruned at its end), as its journal is.
  `CREATE TABLE IF NOT EXISTS ${P.commitWrites} (
    run_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('task', 'submission', 'document')),
    id INTEGER NOT NULL,
    value TEXT NOT NULL CHECK (json_valid(value)),
    PRIMARY KEY (run_id, seq, kind, id)
  ) STRICT`,
];

/** Everything the server's setup runs, in order. */
export const DDL: readonly string[] = [...STORE_DDL, ...PI_DDL];
