PRAGMA foreign_keys = OFF;
BEGIN;
CREATE TABLE agent_attaches (
    run_id TEXT NOT NULL REFERENCES runs ON DELETE CASCADE,
    cli TEXT NOT NULL CHECK (cli IN ('codex', 'pi', 'claude', 'agy')),
    host TEXT,
    port INTEGER NOT NULL,
    sealed BLOB NOT NULL,
    at INTEGER NOT NULL,
    runner TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    PRIMARY KEY (run_id, cli)
  ) STRICT;
CREATE TABLE agent_panes (
    agent_id TEXT PRIMARY KEY REFERENCES agents ON DELETE CASCADE,
    run_id TEXT NOT NULL REFERENCES runs ON DELETE CASCADE
  ) STRICT;
CREATE TABLE agents (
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
  ) STRICT;
CREATE TABLE channel_attempts (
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
  ) STRICT;
CREATE TABLE channel_posts (
    id TEXT PRIMARY KEY,
    channel TEXT NOT NULL,
    conversation TEXT,
    run_id TEXT REFERENCES runs (id),
    wait TEXT,
    moment TEXT NOT NULL,
    body TEXT NOT NULL CHECK (body IS NULL OR json_valid(body)),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL,
    claimed_until INTEGER,
    claim TEXT,
    state TEXT NOT NULL CHECK (state IN ('queued', 'sending', 'sent', 'dropped')),
    reason TEXT,
    created_at INTEGER NOT NULL
  ) STRICT;
CREATE TABLE channel_told (
    channel TEXT NOT NULL,
    run_id TEXT NOT NULL REFERENCES runs (id),
    marker TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (channel, run_id, marker)
  ) STRICT;
CREATE TABLE commands (
    id INTEGER PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs (id),
    kind TEXT NOT NULL,
    body TEXT NOT NULL CHECK (body IS NULL OR json_valid(body)),
    created_at INTEGER NOT NULL,
    taken_at INTEGER,
    refused TEXT,
    tries INTEGER NOT NULL DEFAULT 0,
    answer TEXT CHECK (answer IS NULL OR json_valid(answer))
  ) STRICT;
CREATE TABLE computer_intervals (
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
    PRIMARY KEY (provider, provider_id)
  ) STRICT;
CREATE TABLE computer_ledger (
    provider TEXT NOT NULL,
    session_id TEXT NOT NULL,
    labels TEXT NOT NULL CHECK (labels IS NULL OR json_valid(labels)),
    detail TEXT NOT NULL CHECK (detail IS NULL OR json_valid(detail)),
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (provider, session_id)
  ) STRICT;
CREATE TABLE computer_viewers (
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
  ) STRICT;
CREATE TABLE hand_backs (
    run_id TEXT NOT NULL,
    runner TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    at INTEGER NOT NULL
  ) STRICT;
CREATE TABLE idempotency (
    scope TEXT NOT NULL,
    key TEXT NOT NULL,
    response TEXT NOT NULL CHECK (response IS NULL OR json_valid(response)),
    at INTEGER NOT NULL,
    PRIMARY KEY (scope, key)
  ) STRICT;
CREATE TABLE imported_templates (
    id TEXT NOT NULL,
    source TEXT NOT NULL,
    sha TEXT NOT NULL,
    publisher TEXT NOT NULL,
    files TEXT NOT NULL CHECK (files IS NULL OR json_valid(files)),
    imported_at INTEGER NOT NULL,
    workspace TEXT
  ) STRICT;
CREATE TABLE learning (
    agent_id TEXT NOT NULL REFERENCES agents (id),
    key TEXT NOT NULL,
    value TEXT NOT NULL CHECK (value IS NULL OR json_valid(value)),
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (agent_id, key)
  ) STRICT;
CREATE TABLE learning_items (
    agent_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('note', 'workflow', 'label')),
    name TEXT NOT NULL,
    version INTEGER NOT NULL,
    body TEXT,
    by_run TEXT,
    change TEXT NOT NULL,
    person INTEGER NOT NULL,
    pos INTEGER NOT NULL,
    digest TEXT,
    writers TEXT,
    at INTEGER NOT NULL,
    PRIMARY KEY (agent_id, kind, name, version)
  ) STRICT;
CREATE TABLE learning_ledger (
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
  ) STRICT;
CREATE TABLE learning_proposals (
    run_id TEXT NOT NULL REFERENCES runs (id),
    round INTEGER NOT NULL CHECK (round >= 1),
    agent_id TEXT NOT NULL REFERENCES agents (id),
    turn TEXT NOT NULL CHECK (turn IS NULL OR json_valid(turn)),
    proposal TEXT NOT NULL CHECK (proposal IS NULL OR json_valid(proposal)),
    learning_run_id TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (run_id, round)
  ) STRICT;
CREATE TABLE learning_records (
    agent_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('promotion', 'grade', 'audit', 'lifecycle', 'note')),
    seq INTEGER NOT NULL,
    run_id TEXT,
    workflow TEXT,
    digest TEXT,
    data TEXT NOT NULL CHECK (data IS NULL OR json_valid(data)),
    at INTEGER NOT NULL,
    PRIMARY KEY (agent_id, kind, seq)
  ) STRICT;
CREATE TABLE learning_saves (
    agent_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    id TEXT NOT NULL,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('init', 'run', 'person', 'purged')),
    by_run TEXT,
    merge_key TEXT,
    change TEXT NOT NULL CHECK (change IS NULL OR json_valid(change)),
    PRIMARY KEY (agent_id, version)
  ) STRICT;
CREATE TABLE learning_spend (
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
  ) STRICT;
CREATE TABLE mcp_oauth_pending (
    state TEXT PRIMARY KEY,
    server TEXT NOT NULL,
    -- The sign-in's secret parts, the PKCE verifier and the OAuth client (with its secret), sealed together (store/seal.ts,
    -- AAD mcp_oauth_pending|<state>|sealed): bytes the store never opens, so no sign-in secret is ever in the clear here.
    sealed BLOB NOT NULL,
    -- The sign-in's non-secret working state the callback rebuilds (url, was, scope, kind, discovery, resource): no secret.
    working TEXT CHECK (working IS NULL OR json_valid(working)),
    expires_at INTEGER NOT NULL
  ) STRICT;
CREATE TABLE mcp_servers (
    name TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    auth TEXT NOT NULL,
    protocol TEXT,
    tools TEXT NOT NULL CHECK (tools IS NULL OR json_valid(tools)),
    prices TEXT NOT NULL CHECK (prices IS NULL OR json_valid(prices)),
    -- The remote server's reported info and its instructions, as it gave them: untrusted, bounded at save (mcp-store.ts).
    server_info TEXT CHECK (server_info IS NULL OR json_valid(server_info)),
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
  ) STRICT;
CREATE TABLE minted_tokens (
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
  ) STRICT;
CREATE TABLE paired_computers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    hello TEXT NOT NULL CHECK (hello IS NULL OR json_valid(hello)),
    driver TEXT NOT NULL,
    labels TEXT NOT NULL CHECK (labels IS NULL OR json_valid(labels)),
    token_sha256 TEXT NOT NULL UNIQUE,
    pairing_id TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    seen_at INTEGER,
    revoked_at INTEGER
  ) STRICT;
CREATE TABLE pairing_codes (
    id TEXT NOT NULL UNIQUE,
    code_sha256 TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  ) STRICT;
CREATE TABLE pi_commit_writes (
    run_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('task', 'submission', 'document')),
    id INTEGER NOT NULL,
    value TEXT NOT NULL CHECK (json_valid(value)),
    PRIMARY KEY (run_id, seq, kind, id)
  ) STRICT;
CREATE TABLE pi_conversations (
    run_id TEXT NOT NULL,
    id INTEGER NOT NULL,
    owner_conversation_id INTEGER,
    owner_task_id INTEGER,
    record TEXT NOT NULL CHECK (json_valid(record)),
    PRIMARY KEY (run_id, id)
  ) STRICT;
CREATE TABLE pi_document_revisions (
    run_id TEXT NOT NULL,
    document_id INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('base', 'delta')),
    version INTEGER NOT NULL,
    content TEXT NOT NULL CHECK (json_valid(content)),
    PRIMARY KEY (run_id, document_id, seq)
  ) STRICT;
CREATE TABLE pi_documents (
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
  ) STRICT;
CREATE TABLE pi_entries (
    run_id TEXT NOT NULL,
    id INTEGER NOT NULL,
    conversation_id INTEGER NOT NULL,
    head INTEGER,
    commit_seq INTEGER NOT NULL,
    record TEXT NOT NULL CHECK (json_valid(record)),
    PRIMARY KEY (run_id, id)
  ) STRICT;
CREATE TABLE pi_metadata (
    run_id TEXT PRIMARY KEY,
    next_id TEXT NOT NULL,
    next_seq INTEGER NOT NULL
  ) STRICT;
CREATE TABLE pi_record_ids (
    run_id TEXT NOT NULL,
    id INTEGER NOT NULL,
    record_type TEXT NOT NULL CHECK (record_type IN ('conversation', 'entry', 'task', 'submission', 'document')),
    PRIMARY KEY (run_id, id)
  ) STRICT;
CREATE TABLE pi_submissions (
    run_id TEXT NOT NULL,
    id INTEGER NOT NULL,
    conversation_id INTEGER NOT NULL,
    request_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('queued', 'placed', 'done', 'unanswered')),
    seq INTEGER NOT NULL,
    record TEXT NOT NULL CHECK (json_valid(record)),
    PRIMARY KEY (run_id, id)
  ) STRICT;
CREATE TABLE pi_tasks (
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
  ) STRICT;
CREATE TABLE review_ledger (
    repo TEXT NOT NULL,
    pr INTEGER NOT NULL,
    head_sha TEXT NOT NULL,
    firing_key TEXT NOT NULL DEFAULT '',
    review_id TEXT,
    summary_comment_id TEXT,
    findings TEXT CHECK (findings IS NULL OR json_valid(findings)),
    at INTEGER NOT NULL,
    PRIMARY KEY (repo, pr, head_sha, firing_key)
  ) STRICT;
CREATE TABLE revisions (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents (id),
    parent_id TEXT REFERENCES revisions (id),
    kind TEXT NOT NULL CHECK (kind IN ('agentic', 'workflow')),
    body TEXT NOT NULL CHECK (body IS NULL OR json_valid(body)),
    skills TEXT CHECK (skills IS NULL OR json_valid(skills)),
    package TEXT CHECK (package IS NULL OR json_valid(package)),
    note TEXT,
    external_version TEXT,
    created_at INTEGER NOT NULL,
    mcp_pin TEXT CHECK (mcp_pin IS NULL OR json_valid(mcp_pin)),
    monid_pin TEXT CHECK (monid_pin IS NULL OR json_valid(monid_pin))
  ) STRICT;
CREATE TABLE run_attempts (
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
    PRIMARY KEY (run_id, epoch)
  ) STRICT;
CREATE TABLE run_changes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    state TEXT NOT NULL,
    ended_at INTEGER,
    epoch INTEGER NOT NULL,
    runner TEXT
  ) STRICT;
CREATE TABLE run_launch (
    run_id TEXT PRIMARY KEY REFERENCES runs (id),
    body TEXT NOT NULL CHECK (body IS NULL OR json_valid(body)),
    sealed BLOB,
    census TEXT CHECK (census IS NULL OR json_valid(census)),
    created_at INTEGER NOT NULL
  ) STRICT;
CREATE TABLE run_live (
    run_id TEXT PRIMARY KEY REFERENCES runs (id),
    state TEXT NOT NULL CHECK (state IS NULL OR json_valid(state)),
    updated_at INTEGER NOT NULL
  ) STRICT;
CREATE TABLE run_origins (
    key TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs (id),
    fingerprint TEXT,
    created_at INTEGER NOT NULL
  ) STRICT;
CREATE TABLE runners (
    runner TEXT PRIMARY KEY,
    incarnation TEXT NOT NULL,
    refused TEXT,
    host TEXT,
    port INTEGER,
    seen_at INTEGER NOT NULL,
    version TEXT,
    slots INTEGER,
    knows INTEGER
  ) STRICT;
CREATE TABLE runs (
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
    cost_upper_bound INTEGER NOT NULL DEFAULT 0 CHECK (cost_upper_bound IN (0, 1)),
    metrics TEXT CHECK (metrics IS NULL OR json_valid(metrics)),
    summary TEXT,
    -- How the run ended beside its state (RunOutcome). An ended run: 'escalated' (it finished its work and waits for a
    -- person, which v2 reads as completed with a review) or 'completed'; null is a plain completion. A stopped run:
    -- 'stopped' when a person stopped it (its turn is over, not the run: a message reopens it) or 'cancelled' (over for
    -- good). A failed run says so in its state and needs none. Written in the run's end commit (RunPatch.outcome).
    outcome TEXT CHECK (outcome IS NULL OR outcome IN ('completed', 'escalated', 'stopped', 'cancelled')),
    -- When the run itself was archived (its agent's archive is the agent row's): hidden from the default lists, kept.
    archived_at INTEGER,
    -- The session an imported run came from ({source, session}), written by Store.importRun; null for a run started here.
    imported_from TEXT CHECK (imported_from IS NULL OR json_valid(imported_from)),
    -- The SHA-256 hashes (a JSON array) of the browser sign-in pointers handed to this run at its launch, never the
    -- pointers themselves. Written once with the queued run (runs.create). While the run is running, a sign-in whose
    -- pointer hashes to one of these is in use by it, so forgetting it is refused (sign-ins-store.ts), and its served
    -- output is redacted by every handed pointer. Null when the run was handed none.
    sign_in_handed TEXT CHECK (sign_in_handed IS NULL OR json_valid(sign_in_handed)),
    -- When the run last left 'running' (parked or ended): a Browserbase sign-in it held keeps its save lease for the
    -- settle window after this (the context is still being written back), so a run that binds within it does not save over
    -- the write-back (sign-ins-store.ts / runs.update's save decision). Null until it first leaves running. Other vendors
    -- free the lease the instant it leaves running (no settle window), so this is read only with one.
    left_running_at INTEGER,
    -- The caller's labels (RunLabels): a JSON object of strings, set once with the queued run (runs.create), opaque to the
    -- server and only filtered on (runs.list). Null when it was given none. Added at a server open to a store an earlier
    -- build of this version made (RUNS_LABELS), its runs reading as given none.
    labels TEXT CHECK (labels IS NULL OR json_valid(labels)),
    -- The disk the run's launch named as its own (RunRow.disk: a customer's Archil disk, by its id), set once with the queued
    -- run from its launch body; null for the default disk's. Learning reads an agent's runs on one disk alone. Version 15
    -- (diskUpgrade): added then and written from each run's launch. A purge keeps it on the run's tombstone.
    disk TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    -- The run's listing (RUN_LISTING_COLUMNS): what a runs list shows of it, kept on its row so a list reads rows alone.
    list_mark INTEGER NOT NULL DEFAULT 1,
    listing TEXT CHECK (listing IS NULL OR json_valid(listing)),
    list_status TEXT,
    listing_mark INTEGER NOT NULL DEFAULT 0,
    listing_live INTEGER NOT NULL DEFAULT 0 CHECK (listing_live IN (0, 1)),
    listing_until INTEGER,
    listing_flags INTEGER NOT NULL DEFAULT 0,
    -- When the run was purged (DELETE /runs/{id}, Runs.purge): its row is then a tombstone, every record of what it was
    -- given or did gone and its cost kept, which no list shows and every total still sums. Null: not purged.
    purged_at INTEGER,
    -- WORKSPACE_ADDED.
    workspace TEXT,
    -- RUNS_FETCH_GROUP: the fetch group its start named, which its web_fetch reads are counted under; scopes nothing.
    fetch_group TEXT
  ) STRICT;
CREATE TABLE sealed_keys (
    name TEXT PRIMARY KEY,
    sealed BLOB NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL CHECK (value IS NULL OR json_valid(value)),
    connector_id TEXT,
    updated_at INTEGER NOT NULL
  ) STRICT;
CREATE TABLE sign_in_tombstones (
    id INTEGER PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents (id),
    provider TEXT NOT NULL,
    pointer_sealed BLOB NOT NULL,
    forgotten_at INTEGER NOT NULL
  ) STRICT;
CREATE TABLE sign_ins (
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
  ) STRICT;
CREATE TABLE store_meta (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    schema_version INTEGER NOT NULL,
    flushes INTEGER NOT NULL DEFAULT 0,
    ledger_backfilled INTEGER NOT NULL DEFAULT 0 CHECK (ledger_backfilled IN (0, 1)),
    ledger_rerecorded INTEGER NOT NULL DEFAULT 0 CHECK (ledger_rerecorded IN (0, 1))
  ) STRICT;
CREATE TABLE trigger_conversations (
    trigger_id TEXT NOT NULL REFERENCES triggers (id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    run_id TEXT REFERENCES runs (id),
    -- The key of the firing opening the conversation, whose run has not started (ConversationRow.opener). Added at a
    -- server open to a store an earlier build of this version made (TRIGGER_CONVERSATIONS_OPENER).
    opener TEXT,
    created_at INTEGER NOT NULL,
    last_at INTEGER NOT NULL,
    PRIMARY KEY (trigger_id, key)
  ) STRICT;
CREATE TABLE trigger_firings (
    trigger_id TEXT NOT NULL REFERENCES triggers (id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    by TEXT,
    nominal_at INTEGER,
    status TEXT NOT NULL CHECK (status IN ('due', 'started', 'sent', 'skipped', 'failed', 'missed', 'ignored')),
    at INTEGER NOT NULL,
    run_id TEXT REFERENCES runs (id) ON DELETE SET NULL,
    reason TEXT,
    error TEXT CHECK (error IS NULL OR json_valid(error)),
    count INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER,
    notified INTEGER,
    catch_up INTEGER,
    paused INTEGER,
    payload TEXT,
    attrs TEXT CHECK (attrs IS NULL OR json_valid(attrs)),
    shown INTEGER,
    waits_on TEXT,
    -- What the launch hook told the host of the firing's run (FiringRow.hooked): the lowest cap any hand of it told, so
    -- the host's start never runs past it. Added at a server open to a store an earlier build of this version made
    -- (TRIGGER_FIRINGS_HOOKED).
    hooked TEXT CHECK (hooked IS NULL OR json_valid(hooked)),
    PRIMARY KEY (trigger_id, key)
  ) STRICT;
CREATE TABLE trigger_scopes (
    kind TEXT NOT NULL,
    scope TEXT NOT NULL,
    trigger_id TEXT NOT NULL REFERENCES triggers (id) ON DELETE CASCADE,
    PRIMARY KEY (kind, scope)
  ) STRICT;
CREATE TABLE trigger_settings (
    adapter TEXT NOT NULL,
    scope TEXT NOT NULL,
    field TEXT NOT NULL,
    sealed TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (adapter, scope, field)
  ) STRICT;
CREATE TABLE triggers (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents (id),
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    source TEXT NOT NULL CHECK (source IS NULL OR json_valid(source)),
    target TEXT NOT NULL CHECK (target IS NULL OR json_valid(target)),
    next_at INTEGER,
    last_run_id TEXT REFERENCES runs (id) ON DELETE SET NULL,
    catchup_window_s INTEGER,
    failures_in_a_row INTEGER NOT NULL DEFAULT 0,
    disabled TEXT CHECK (disabled IS NULL OR json_valid(disabled)),
    max_active_runs INTEGER CHECK (max_active_runs IS NULL OR max_active_runs BETWEEN 1 AND 100),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    -- The template package whose apply made or last kept the trigger (TriggerRow.templateId), null for one a person made:
    -- a template update removes only triggers marked with its own package. Written by the apply alone; a move to another
    -- agent clears it. Added at a server open to a store an earlier build of this version made (TRIGGERS_TEMPLATE_ID).
    template_id TEXT,
    UNIQUE (agent_id, name)
  ) STRICT;
INSERT INTO "agents" ("id", "name", "description", "current_revision", "created_at", "archived_at", "external_ref", "purged_at", "workspace") VALUES ('agent-fixture', 'Fixture', NULL, 'rev-agent', 1767614400000, NULL, NULL, NULL, NULL);
INSERT INTO "agents" ("id", "name", "description", "current_revision", "created_at", "archived_at", "external_ref", "purged_at", "workspace") VALUES ('flow-fixture', 'Workflow fixture', NULL, 'rev-flow', 1767614400000, NULL, NULL, NULL, NULL);
INSERT INTO "agents" ("id", "name", "description", "current_revision", "created_at", "archived_at", "external_ref", "purged_at", "workspace") VALUES ('native-fixture', 'Native fixture', NULL, 'rev-native', 1767614400000, NULL, NULL, NULL, NULL);
INSERT INTO "commands" ("id", "run_id", "kind", "body", "created_at", "taken_at", "refused", "tries", "answer") VALUES (1, 'run-cancelled', 'cancel', 'null', 1767614400000, 1767614400000, NULL, 0, NULL);
INSERT INTO "commands" ("id", "run_id", "kind", "body", "created_at", "taken_at", "refused", "tries", "answer") VALUES (2, 'run-end-retry', 'stop', 'null', 1767614400000, NULL, NULL, 0, NULL);
INSERT INTO "commands" ("id", "run_id", "kind", "body", "created_at", "taken_at", "refused", "tries", "answer") VALUES (3, 'run-person-stopped', 'stop', 'null', 1767614400000, 1767614400000, NULL, 0, NULL);
INSERT INTO "commands" ("id", "run_id", "kind", "body", "created_at", "taken_at", "refused", "tries", "answer") VALUES (4, 'run-reopened', 'steer', '{"text":"Read the next page."}', 1767614400000, NULL, NULL, 0, NULL);
INSERT INTO "hand_backs" ("run_id", "runner", "epoch", "at") VALUES ('run-backoff', 'fixture-runner', 1, 1767614400000);
INSERT INTO "hand_backs" ("run_id", "runner", "epoch", "at") VALUES ('run-end-retry', 'fixture-runner', 1, 1767614400000);
INSERT INTO "learning_ledger" ("run_id", "agent_id", "started_at", "path", "workflow", "digest", "not_served", "job_usd", "look_back_usd", "cost", "workflow_calls") VALUES ('run-cancelled', 'agent-fixture', 1767614400000, 'agent', NULL, NULL, NULL, NULL, 0.0, 'unknown', '[]');
INSERT INTO "learning_ledger" ("run_id", "agent_id", "started_at", "path", "workflow", "digest", "not_served", "job_usd", "look_back_usd", "cost", "workflow_calls") VALUES ('run-cli-interrupted', 'agent-fixture', 1767614400000, 'agent', NULL, NULL, NULL, NULL, 0.0, 'unknown', '[]');
INSERT INTO "learning_ledger" ("run_id", "agent_id", "started_at", "path", "workflow", "digest", "not_served", "job_usd", "look_back_usd", "cost", "workflow_calls") VALUES ('run-completed', 'agent-fixture', 1767614400000, 'agent', NULL, NULL, NULL, 0.01, 0.0, 'known', '[]');
INSERT INTO "learning_ledger" ("run_id", "agent_id", "started_at", "path", "workflow", "digest", "not_served", "job_usd", "look_back_usd", "cost", "workflow_calls") VALUES ('run-completed-workflow', 'flow-fixture', 1767614400000, 'agent', NULL, NULL, NULL, 0.01, 0.0, 'known', '[]');
INSERT INTO "learning_ledger" ("run_id", "agent_id", "started_at", "path", "workflow", "digest", "not_served", "job_usd", "look_back_usd", "cost", "workflow_calls") VALUES ('run-escalated', 'flow-fixture', 1767614400000, 'agent', NULL, NULL, NULL, NULL, 0.0, 'unknown', '[]');
INSERT INTO "learning_ledger" ("run_id", "agent_id", "started_at", "path", "workflow", "digest", "not_served", "job_usd", "look_back_usd", "cost", "workflow_calls") VALUES ('run-failed', 'agent-fixture', 1767614400000, 'agent', NULL, NULL, NULL, NULL, 0.0, 'unknown', '[]');
INSERT INTO "learning_ledger" ("run_id", "agent_id", "started_at", "path", "workflow", "digest", "not_served", "job_usd", "look_back_usd", "cost", "workflow_calls") VALUES ('run-imported', 'agent-fixture', 1767614400000, 'agent', NULL, NULL, NULL, 0.01, 0.0, 'known', '[]');
INSERT INTO "learning_ledger" ("run_id", "agent_id", "started_at", "path", "workflow", "digest", "not_served", "job_usd", "look_back_usd", "cost", "workflow_calls") VALUES ('run-person-stopped', 'agent-fixture', 1767614400000, 'agent', NULL, NULL, NULL, NULL, 0.0, 'unknown', '[]');
INSERT INTO "learning_ledger" ("run_id", "agent_id", "started_at", "path", "workflow", "digest", "not_served", "job_usd", "look_back_usd", "cost", "workflow_calls") VALUES ('run-reopened', 'agent-fixture', 1767614400000, 'agent', NULL, NULL, NULL, 0.01, 0.0, 'known', '[]');
INSERT INTO "pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-backoff', 1, NULL, NULL, '{"id":1}');
INSERT INTO "pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-cancelled', 1, NULL, NULL, '{"id":1}');
INSERT INTO "pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-claimed', 1, NULL, NULL, '{"id":1}');
INSERT INTO "pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-cli-interrupted', 1, NULL, NULL, '{"id":1}');
INSERT INTO "pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-completed', 1, NULL, NULL, '{"id":1}');
INSERT INTO "pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-completed-workflow', 1, NULL, NULL, '{"id":1}');
INSERT INTO "pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-end-retry', 1, NULL, NULL, '{"id":1}');
INSERT INTO "pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-escalated', 1, NULL, NULL, '{"id":1}');
INSERT INTO "pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-failed', 1, NULL, NULL, '{"id":1}');
INSERT INTO "pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-held-person', 1, NULL, NULL, '{"id":1}');
INSERT INTO "pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-imported', 1, NULL, NULL, '{"id":1}');
INSERT INTO "pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-native-busy', 1, NULL, NULL, '{"id":1}');
INSERT INTO "pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-parked-approval', 1, NULL, NULL, '{"id":1}');
INSERT INTO "pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-parked-budget', 1, NULL, NULL, '{"id":1}');
INSERT INTO "pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-parked-pause', 1, NULL, NULL, '{"id":1}');
INSERT INTO "pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-parked-question', 1, NULL, NULL, '{"id":1}');
INSERT INTO "pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-person-stopped', 1, NULL, NULL, '{"id":1}');
INSERT INTO "pi_conversations" ("run_id", "id", "owner_conversation_id", "owner_task_id", "record") VALUES ('run-reopened', 1, NULL, NULL, '{"id":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-backoff', 2, 1, NULL, 1, '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-cancelled', 2, 1, NULL, 1, '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-cancelled', 3, 1, NULL, 1, '{"kind":"agentrun.end","data":{"state":"stopped","outcome":"cancelled","summary":"cancelled"},"id":3,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-claimed', 2, 1, NULL, 1, '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-cli-interrupted', 2, 1, NULL, 1, '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-cli-interrupted', 3, 1, NULL, 1, '{"kind":"agentrun.turn.start","data":{"at":1767614400000},"id":3,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-cli-interrupted', 4, 1, NULL, 1, '{"kind":"agentrun.turn.end","data":{"status":"interrupted"},"id":4,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-cli-interrupted', 5, 1, NULL, 1, '{"kind":"agentrun.end","data":{"state":"stopped","outcome":"stopped","summary":"the turn was interrupted"},"id":5,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-completed', 2, 1, NULL, 1, '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-completed', 3, 1, NULL, 1, '{"kind":"pi.assistant","model":[{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"The fixture was read."}],"usage":{"cost":{"total":0.01}},"timestamp":1767614401000}],"id":3,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-completed', 4, 1, NULL, 1, '{"kind":"agentrun.end","data":{"state":"ended","outcome":"completed","summary":"The fixture was read.","costUsd":0.01},"id":4,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-completed-workflow', 2, 1, NULL, 1, '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-completed-workflow', 3, 1, NULL, 1, '{"kind":"agentrun.end","data":{"state":"ended","outcome":"completed","summary":"The fixture was read.","costUsd":0.01,"output":{"answer":"The fixture was read."}},"id":3,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-end-retry', 2, 1, NULL, 1, '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-escalated', 2, 1, NULL, 1, '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-escalated', 3, 1, NULL, 1, '{"kind":"agentrun.end","data":{"state":"ended","outcome":"escalated","review":{"kind":"review","node":null,"reason":"Check the selected page."}},"id":3,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-failed', 2, 1, NULL, 1, '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-failed', 3, 1, NULL, 1, '{"kind":"agentrun.end","data":{"state":"failed","summary":"The fixture could not read the page."},"id":3,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-held-person', 2, 1, NULL, 1, '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-held-person', 3, 1, NULL, 1, '{"kind":"agent.handover","data":{"state":"waiting","id":"handover-1","session":"browser-1","instruction":"Choose a page.","completion_condition":"The page is selected.","asked_at":"2026-01-05T12:00:01.000Z","expires_at":"2026-01-05T13:00:00.000Z"},"id":3,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-imported', 2, 1, NULL, 1, '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-imported', 3, 1, NULL, 1, '{"kind":"pi.assistant","model":[{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"The fixture was read."}],"usage":{"cost":{"total":0.01}},"timestamp":1767614401000}],"id":3,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-native-busy', 2, 1, NULL, 1, '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-native-busy', 3, 1, NULL, 1, '{"kind":"agentrun.native.waiting","data":{"project":"/fixture/project"},"id":3,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-parked-approval', 2, 1, NULL, 1, '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-parked-approval', 3, 1, NULL, 1, '{"kind":"pi.assistant","model":[{"role":"assistant","stopReason":"tool_use","content":[{"type":"toolCall","id":"call-1","name":"web_fetch","arguments":{"url":"https://example.test/page"}}],"timestamp":1767614401000}],"id":3,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-parked-approval', 4, 1, NULL, 1, '{"kind":"agentrun.ask","data":{"callId":"call-1","tool":"web_fetch","args":{"url":"https://example.test/page"},"requestedAt":"2026-01-05T12:00:02.000Z","price":0.01},"id":4,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-parked-budget', 2, 1, NULL, 1, '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-parked-budget', 3, 1, NULL, 1, '{"kind":"agentrun.budget","data":{"pending":{"kind":"budget","cap_usd":0.5,"spent_usd":0.4,"held_usd":0.05,"needs_usd":0.2,"least_cap_usd":0.65,"suggested_cap_usd":1},"words":"Out of budget."},"id":3,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-parked-pause', 2, 1, NULL, 1, '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-parked-pause', 3, 1, NULL, 1, '{"kind":"agentrun.pause","data":{"takes":[]},"id":3,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-parked-question', 2, 1, NULL, 1, '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-parked-question', 3, 1, NULL, 1, '{"kind":"pi.assistant","model":[{"role":"assistant","stopReason":"tool_use","content":[{"type":"toolCall","id":"call-1","name":"ask_person","arguments":{"question":"Which page should I read?"}}],"timestamp":1767614401000}],"id":3,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-parked-question', 4, 1, NULL, 1, '{"kind":"pi.tool-result","model":[{"role":"tool","toolCallId":"call-1","content":[{"type":"text","text":"ok"}],"timestamp":1767614402000}],"id":4,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-person-stopped', 2, 1, NULL, 1, '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-person-stopped', 3, 1, NULL, 1, '{"kind":"agentrun.end","data":{"state":"stopped","outcome":"stopped","summary":"Stopped by the person."},"id":3,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-reopened', 2, 1, NULL, 1, '{"kind":"pi.user","model":[{"role":"user","content":"Read the fixture.","timestamp":1767614400000}],"id":2,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-reopened', 3, 1, NULL, 1, '{"kind":"pi.assistant","model":[{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"The fixture was read."}],"usage":{"cost":{"total":0.01}},"timestamp":1767614401000}],"id":3,"conversationId":1}');
INSERT INTO "pi_entries" ("run_id", "id", "conversation_id", "head", "commit_seq", "record") VALUES ('run-reopened', 4, 1, NULL, 1, '{"kind":"agentrun.end","data":{"state":"ended","outcome":"completed","summary":"The fixture was read.","costUsd":0.01},"id":4,"conversationId":1}');
INSERT INTO "pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-backoff', '3', 2);
INSERT INTO "pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-cancelled', '4', 2);
INSERT INTO "pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-claimed', '3', 2);
INSERT INTO "pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-cli-interrupted', '6', 2);
INSERT INTO "pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-completed', '5', 2);
INSERT INTO "pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-completed-workflow', '4', 2);
INSERT INTO "pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-end-retry', '3', 2);
INSERT INTO "pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-escalated', '4', 2);
INSERT INTO "pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-failed', '4', 2);
INSERT INTO "pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-held-person', '4', 2);
INSERT INTO "pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-imported', '4', 2);
INSERT INTO "pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-native-busy', '4', 2);
INSERT INTO "pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-parked-approval', '5', 2);
INSERT INTO "pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-parked-budget', '4', 2);
INSERT INTO "pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-parked-pause', '4', 2);
INSERT INTO "pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-parked-question', '5', 2);
INSERT INTO "pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-person-stopped', '4', 2);
INSERT INTO "pi_metadata" ("run_id", "next_id", "next_seq") VALUES ('run-reopened', '5', 2);
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-backoff', 1, 'conversation');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-backoff', 2, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-cancelled', 1, 'conversation');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-cancelled', 2, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-cancelled', 3, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-claimed', 1, 'conversation');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-claimed', 2, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-cli-interrupted', 1, 'conversation');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-cli-interrupted', 2, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-cli-interrupted', 3, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-cli-interrupted', 4, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-cli-interrupted', 5, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-completed', 1, 'conversation');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-completed', 2, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-completed', 3, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-completed', 4, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-completed-workflow', 1, 'conversation');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-completed-workflow', 2, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-completed-workflow', 3, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-end-retry', 1, 'conversation');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-end-retry', 2, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-escalated', 1, 'conversation');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-escalated', 2, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-escalated', 3, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-failed', 1, 'conversation');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-failed', 2, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-failed', 3, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-held-person', 1, 'conversation');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-held-person', 2, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-held-person', 3, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-imported', 1, 'conversation');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-imported', 2, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-imported', 3, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-native-busy', 1, 'conversation');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-native-busy', 2, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-native-busy', 3, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-parked-approval', 1, 'conversation');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-parked-approval', 2, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-parked-approval', 3, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-parked-approval', 4, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-parked-budget', 1, 'conversation');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-parked-budget', 2, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-parked-budget', 3, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-parked-pause', 1, 'conversation');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-parked-pause', 2, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-parked-pause', 3, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-parked-question', 1, 'conversation');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-parked-question', 2, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-parked-question', 3, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-parked-question', 4, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-person-stopped', 1, 'conversation');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-person-stopped', 2, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-person-stopped', 3, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-reopened', 1, 'conversation');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-reopened', 2, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-reopened', 3, 'entry');
INSERT INTO "pi_record_ids" ("run_id", "id", "record_type") VALUES ('run-reopened', 4, 'entry');
INSERT INTO "revisions" ("id", "agent_id", "parent_id", "kind", "body", "skills", "package", "note", "external_version", "created_at", "mcp_pin", "monid_pin") VALUES ('rev-agent', 'agent-fixture', NULL, 'agentic', '{"instructions":"Read the fixture."}', NULL, NULL, NULL, NULL, 1767614400000, NULL, NULL);
INSERT INTO "revisions" ("id", "agent_id", "parent_id", "kind", "body", "skills", "package", "note", "external_version", "created_at", "mcp_pin", "monid_pin") VALUES ('rev-flow', 'flow-fixture', NULL, 'workflow', '{"workflow":{"v":2,"name":"fixture","schemas":{"Input":{"type":"object"},"Output":{"type":"object"}},"input":{"schemaId":"Input"},"output":{"schemaId":"Output","path":"answer"},"root":{"node":"chain","steps":[{"node":"extract","label":"answer","instructions":"Read the fixture.","out":"Output","as":"answer"}]}}}', NULL, NULL, NULL, NULL, 1767614400000, NULL, NULL);
INSERT INTO "revisions" ("id", "agent_id", "parent_id", "kind", "body", "skills", "package", "note", "external_version", "created_at", "mcp_pin", "monid_pin") VALUES ('rev-native', 'native-fixture', NULL, 'agentic', '{"instructions":"Read the fixture.","native":{"runtime":"claude-code","project":"/fixture/project","selector":{"kind":"project"},"machine_id":"fixture-machine","version":null,"model":null,"fingerprint":"fixture-fingerprint","configuration":[],"skills":[],"mcp_servers":[],"issues":[],"state":"ready","connected":true,"verified_at":"2026-01-05T12:00:00.000Z","capabilities":{"launch":true,"learning":false,"workflows":false,"approval":"native","usage":true}}}', NULL, NULL, NULL, NULL, 1767614400000, NULL, NULL);
INSERT INTO "run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-backoff', 1, 1, 1, NULL, NULL, 'fixture-runner', 'queued', 2, 1767614400000);
INSERT INTO "run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-cancelled', 1, 1, 1, NULL, NULL, 'fixture-runner', 'queued', 2, 1767614400000);
INSERT INTO "run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-claimed', 1, 1, 1, NULL, NULL, 'fixture-runner', 'queued', 2, 1767614400000);
INSERT INTO "run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-cli-interrupted', 1, 1, 1, NULL, NULL, 'fixture-runner', 'queued', 2, 1767614400000);
INSERT INTO "run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-completed', 1, 1, 1, NULL, NULL, 'fixture-runner', 'queued', 2, 1767614400000);
INSERT INTO "run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-completed-workflow', 1, 1, 1, NULL, NULL, 'fixture-runner', 'queued', 2, 1767614400000);
INSERT INTO "run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-end-retry', 1, 1, 1, NULL, 'retry', 'fixture-runner', 'queued', 2, 1767614400000);
INSERT INTO "run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-escalated', 1, 1, 1, NULL, NULL, 'fixture-runner', 'queued', 2, 1767614400000);
INSERT INTO "run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-failed', 1, 1, 1, NULL, NULL, 'fixture-runner', 'queued', 2, 1767614400000);
INSERT INTO "run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-held-person', 1, 1, 1, NULL, NULL, 'fixture-runner', 'queued', 2, 1767614400000);
INSERT INTO "run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-native-busy', 1, 1, 1, NULL, NULL, 'fixture-runner', 'queued', 2, 1767614400000);
INSERT INTO "run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-parked-approval', 1, 1, 1, NULL, NULL, 'fixture-runner', 'queued', 2, 1767614400000);
INSERT INTO "run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-parked-budget', 1, 1, 1, NULL, NULL, 'fixture-runner', 'queued', 2, 1767614400000);
INSERT INTO "run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-parked-pause', 1, 1, 1, NULL, NULL, 'fixture-runner', 'queued', 2, 1767614400000);
INSERT INTO "run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-parked-question', 1, 1, 1, NULL, NULL, 'fixture-runner', 'queued', 2, 1767614400000);
INSERT INTO "run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-person-stopped', 1, 1, 1, NULL, NULL, 'fixture-runner', 'queued', 2, 1767614400000);
INSERT INTO "run_attempts" ("run_id", "epoch", "turn", "attempt", "cause", "cut", "runner", "from_state", "journal_from", "claimed_at") VALUES ('run-reopened', 1, 1, 1, NULL, NULL, 'fixture-runner', 'queued', 2, 1767614400000);
INSERT INTO "run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES (1, 'run-backoff', 'running', NULL, 2, NULL);
INSERT INTO "run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES (10, 'run-native-busy', 'parked', NULL, 2, NULL);
INSERT INTO "run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES (11, 'run-parked-approval', 'parked', NULL, 2, NULL);
INSERT INTO "run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES (12, 'run-parked-budget', 'parked', NULL, 2, NULL);
INSERT INTO "run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES (13, 'run-parked-pause', 'parked', NULL, 1, 'fixture-runner');
INSERT INTO "run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES (14, 'run-parked-pause', 'parked', NULL, 2, NULL);
INSERT INTO "run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES (15, 'run-parked-question', 'parked', NULL, 2, NULL);
INSERT INTO "run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES (16, 'run-person-stopped', 'stopped', 1767614400000, 2, NULL);
INSERT INTO "run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES (18, 'run-reopened', 'ended', 1767614400000, 2, NULL);
INSERT INTO "run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES (19, 'run-reopened', 'running', NULL, 2, NULL);
INSERT INTO "run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES (2, 'run-cancelled', 'stopped', 1767614400000, 2, NULL);
INSERT INTO "run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES (3, 'run-cli-interrupted', 'stopped', 1767614400000, 2, NULL);
INSERT INTO "run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES (4, 'run-completed', 'ended', 1767614400000, 2, NULL);
INSERT INTO "run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES (5, 'run-completed-workflow', 'ended', 1767614400000, 2, NULL);
INSERT INTO "run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES (6, 'run-end-retry', 'running', NULL, 2, NULL);
INSERT INTO "run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES (7, 'run-escalated', 'ended', 1767614400000, 2, NULL);
INSERT INTO "run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES (8, 'run-failed', 'failed', 1767614400000, 2, NULL);
INSERT INTO "run_changes" ("seq", "run_id", "state", "ended_at", "epoch", "runner") VALUES (9, 'run-native-busy', 'parked', NULL, 1, 'fixture-runner');
INSERT INTO "run_launch" ("run_id", "body", "sealed", "census", "created_at") VALUES ('run-backoff', '{"input":{"content":"Read the fixture."},"title":"backoff","place":{"mode":"runner"}}', NULL, NULL, 1767614400000);
INSERT INTO "run_launch" ("run_id", "body", "sealed", "census", "created_at") VALUES ('run-cancelled', '{"input":{"content":"Read the fixture."},"title":"cancelled","place":{"mode":"runner"}}', NULL, NULL, 1767614400000);
INSERT INTO "run_launch" ("run_id", "body", "sealed", "census", "created_at") VALUES ('run-claimed', '{"input":{"content":"Read the fixture."},"title":"claimed","place":{"mode":"runner"}}', NULL, NULL, 1767614400000);
INSERT INTO "run_launch" ("run_id", "body", "sealed", "census", "created_at") VALUES ('run-cli-interrupted', '{"input":{"content":"Read the fixture."},"title":"cli-interrupted","place":{"mode":"runner"},"harness":"codex"}', NULL, NULL, 1767614400000);
INSERT INTO "run_launch" ("run_id", "body", "sealed", "census", "created_at") VALUES ('run-completed', '{"input":{"content":"Read the fixture."},"title":"completed","place":{"mode":"runner"}}', NULL, NULL, 1767614400000);
INSERT INTO "run_launch" ("run_id", "body", "sealed", "census", "created_at") VALUES ('run-completed-workflow', '{"input":{},"title":"completed-workflow","place":{"mode":"runner"}}', NULL, NULL, 1767614400000);
INSERT INTO "run_launch" ("run_id", "body", "sealed", "census", "created_at") VALUES ('run-end-retry', '{"input":{"content":"Read the fixture."},"title":"end-retry","place":{"mode":"runner"}}', NULL, NULL, 1767614400000);
INSERT INTO "run_launch" ("run_id", "body", "sealed", "census", "created_at") VALUES ('run-escalated', '{"input":{},"title":"escalated","place":{"mode":"runner"}}', NULL, NULL, 1767614400000);
INSERT INTO "run_launch" ("run_id", "body", "sealed", "census", "created_at") VALUES ('run-failed', '{"input":{"content":"Read the fixture."},"title":"failed","place":{"mode":"runner"}}', NULL, NULL, 1767614400000);
INSERT INTO "run_launch" ("run_id", "body", "sealed", "census", "created_at") VALUES ('run-held-person', '{"input":{"content":"Read the fixture."},"title":"held-person","place":{"mode":"runner"}}', NULL, NULL, 1767614400000);
INSERT INTO "run_launch" ("run_id", "body", "sealed", "census", "created_at") VALUES ('run-imported', '{"input":{"content":"Read the fixture."},"title":"Imported fixture","place":{"mode":"runner"}}', NULL, NULL, 1767614400000);
INSERT INTO "run_launch" ("run_id", "body", "sealed", "census", "created_at") VALUES ('run-learning', '{"input":{"runId":"run-completed"},"title":"learning","place":{"mode":"runner"},"harness":"learning"}', NULL, NULL, 1767614400000);
INSERT INTO "run_launch" ("run_id", "body", "sealed", "census", "created_at") VALUES ('run-native', '{"input":{"content":"Read the fixture."},"title":"native","place":{"mode":"runner"},"native":{"runtime":"claude-code","project":"/fixture/project","selector":{"kind":"project"},"machine_id":"fixture-machine","version":null,"model":null,"fingerprint":"fixture-fingerprint","configuration":[],"skills":[],"mcp_servers":[],"issues":[],"state":"ready","connected":true,"verified_at":"2026-01-05T12:00:00.000Z","capabilities":{"launch":true,"learning":false,"workflows":false,"approval":"native","usage":true}}}', NULL, NULL, 1767614400000);
INSERT INTO "run_launch" ("run_id", "body", "sealed", "census", "created_at") VALUES ('run-native-busy', '{"input":{"content":"Read the fixture."},"title":"native-busy","place":{"mode":"runner"},"native":{"runtime":"claude-code","project":"/fixture/project","selector":{"kind":"project"},"machine_id":"fixture-machine","version":null,"model":null,"fingerprint":"fixture-fingerprint","configuration":[],"skills":[],"mcp_servers":[],"issues":[],"state":"ready","connected":true,"verified_at":"2026-01-05T12:00:00.000Z","capabilities":{"launch":true,"learning":false,"workflows":false,"approval":"native","usage":true}}}', NULL, NULL, 1767614400000);
INSERT INTO "run_launch" ("run_id", "body", "sealed", "census", "created_at") VALUES ('run-parked-approval', '{"input":{"content":"Read the fixture."},"title":"parked-approval","place":{"mode":"runner"}}', NULL, NULL, 1767614400000);
INSERT INTO "run_launch" ("run_id", "body", "sealed", "census", "created_at") VALUES ('run-parked-budget', '{"input":{"content":"Read the fixture."},"title":"parked-budget","place":{"mode":"runner"},"max_cost_usd":0.5}', NULL, NULL, 1767614400000);
INSERT INTO "run_launch" ("run_id", "body", "sealed", "census", "created_at") VALUES ('run-parked-pause', '{"input":{},"title":"parked-pause","place":{"mode":"runner"}}', NULL, NULL, 1767614400000);
INSERT INTO "run_launch" ("run_id", "body", "sealed", "census", "created_at") VALUES ('run-parked-question', '{"input":{"content":"Read the fixture."},"title":"parked-question","place":{"mode":"runner"}}', NULL, NULL, 1767614400000);
INSERT INTO "run_launch" ("run_id", "body", "sealed", "census", "created_at") VALUES ('run-person-stopped', '{"input":{"content":"Read the fixture."},"title":"person-stopped","place":{"mode":"runner"}}', NULL, NULL, 1767614400000);
INSERT INTO "run_launch" ("run_id", "body", "sealed", "census", "created_at") VALUES ('run-queued', '{"input":{"content":"Read the fixture."},"title":"queued","place":{"mode":"runner"}}', NULL, NULL, 1767614400000);
INSERT INTO "run_launch" ("run_id", "body", "sealed", "census", "created_at") VALUES ('run-reopened', '{"input":{"content":"Read the fixture."},"title":"reopened","place":{"mode":"runner"}}', NULL, NULL, 1767614400000);
INSERT INTO "run_launch" ("run_id", "body", "sealed", "census", "created_at") VALUES ('run-workflow', '{"input":{},"title":"workflow","place":{"mode":"runner"}}', NULL, NULL, 1767614400000);
INSERT INTO "runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "cost_upper_bound", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "labels", "disk", "started_at", "ended_at", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "workspace", "fetch_group") VALUES ('run-backoff', 'agent-fixture', 'rev-agent', 'running', 2, NULL, NULL, NULL, 1767614460000, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 1767614400000, NULL, 4, NULL, NULL, 0, 0, NULL, 0, NULL, NULL, NULL);
INSERT INTO "runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "cost_upper_bound", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "labels", "disk", "started_at", "ended_at", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "workspace", "fetch_group") VALUES ('run-cancelled', 'agent-fixture', 'rev-agent', 'stopped', 2, NULL, NULL, NULL, NULL, NULL, 0, NULL, 'cancelled', 'cancelled', NULL, NULL, NULL, 1767614400000, NULL, NULL, 1767614400000, 1767614400000, 6, NULL, 'cancelled', 0, 0, NULL, 0, NULL, NULL, NULL);
INSERT INTO "runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "cost_upper_bound", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "labels", "disk", "started_at", "ended_at", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "workspace", "fetch_group") VALUES ('run-claimed', 'agent-fixture', 'rev-agent', 'running', 1, 'fixture-runner', 1767614460000, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 1767614400000, NULL, 3, NULL, NULL, 0, 0, NULL, 0, NULL, NULL, NULL);
INSERT INTO "runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "cost_upper_bound", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "labels", "disk", "started_at", "ended_at", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "workspace", "fetch_group") VALUES ('run-cli-interrupted', 'agent-fixture', 'rev-agent', 'stopped', 2, NULL, NULL, NULL, NULL, NULL, 0, NULL, 'the turn was interrupted', 'stopped', NULL, NULL, NULL, 1767614400000, NULL, NULL, 1767614400000, 1767614400000, 4, NULL, NULL, 0, 0, NULL, 0, NULL, NULL, NULL);
INSERT INTO "runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "cost_upper_bound", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "labels", "disk", "started_at", "ended_at", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "workspace", "fetch_group") VALUES ('run-completed', 'agent-fixture', 'rev-agent', 'ended', 2, NULL, NULL, NULL, NULL, 0.01, 0, NULL, 'The fixture was read.', 'completed', NULL, NULL, NULL, 1767614400000, NULL, NULL, 1767614400000, 1767614400000, 4, NULL, 'completed', 0, 0, NULL, 0, NULL, NULL, NULL);
INSERT INTO "runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "cost_upper_bound", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "labels", "disk", "started_at", "ended_at", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "workspace", "fetch_group") VALUES ('run-completed-workflow', 'flow-fixture', 'rev-flow', 'ended', 2, NULL, NULL, NULL, NULL, 0.01, 0, NULL, 'The fixture was read.', 'completed', NULL, NULL, NULL, 1767614400000, NULL, NULL, 1767614400000, 1767614400000, 4, NULL, 'completed', 0, 0, NULL, 0, NULL, NULL, NULL);
INSERT INTO "runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "cost_upper_bound", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "labels", "disk", "started_at", "ended_at", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "workspace", "fetch_group") VALUES ('run-end-retry', 'agent-fixture', 'rev-agent', 'running', 2, NULL, NULL, NULL, 1767614460000, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 1767614400000, NULL, 5, NULL, NULL, 0, 0, NULL, 0, NULL, NULL, NULL);
INSERT INTO "runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "cost_upper_bound", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "labels", "disk", "started_at", "ended_at", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "workspace", "fetch_group") VALUES ('run-escalated', 'flow-fixture', 'rev-flow', 'ended', 2, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, 'escalated', NULL, NULL, NULL, 1767614400000, NULL, NULL, 1767614400000, 1767614400000, 4, NULL, 'completed', 0, 0, NULL, 0, NULL, NULL, NULL);
INSERT INTO "runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "cost_upper_bound", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "labels", "disk", "started_at", "ended_at", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "workspace", "fetch_group") VALUES ('run-failed', 'agent-fixture', 'rev-agent', 'failed', 2, NULL, NULL, NULL, NULL, NULL, 0, NULL, 'The fixture could not read the page.', NULL, NULL, NULL, NULL, 1767614400000, NULL, NULL, 1767614400000, 1767614400000, 4, NULL, 'failed', 0, 0, NULL, 0, NULL, NULL, NULL);
INSERT INTO "runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "cost_upper_bound", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "labels", "disk", "started_at", "ended_at", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "workspace", "fetch_group") VALUES ('run-held-person', 'agent-fixture', 'rev-agent', 'running', 1, 'fixture-runner', 1767614460000, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 1767614400000, NULL, 3, NULL, NULL, 0, 0, NULL, 0, NULL, NULL, NULL);
INSERT INTO "runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "cost_upper_bound", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "labels", "disk", "started_at", "ended_at", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "workspace", "fetch_group") VALUES ('run-imported', 'agent-fixture', 'rev-agent', 'ended', 0, NULL, NULL, NULL, NULL, 0.01, 0, NULL, 'The fixture was read.', NULL, NULL, '{"source":"codex","session":"fixture-imported-session"}', NULL, NULL, NULL, NULL, 1767614400000, 1767614401000, 2, NULL, 'completed', 0, 0, NULL, 0, NULL, NULL, NULL);
INSERT INTO "runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "cost_upper_bound", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "labels", "disk", "started_at", "ended_at", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "workspace", "fetch_group") VALUES ('run-learning', 'agent-fixture', 'rev-agent', 'queued', 0, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 1767614400000, NULL, 1, NULL, NULL, 0, 0, NULL, 0, NULL, NULL, NULL);
INSERT INTO "runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "cost_upper_bound", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "labels", "disk", "started_at", "ended_at", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "workspace", "fetch_group") VALUES ('run-native', 'native-fixture', 'rev-native', 'queued', 0, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 1767614400000, NULL, 1, NULL, NULL, 0, 0, NULL, 0, NULL, NULL, NULL);
INSERT INTO "runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "cost_upper_bound", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "labels", "disk", "started_at", "ended_at", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "workspace", "fetch_group") VALUES ('run-native-busy', 'native-fixture', 'rev-native', 'parked', 2, NULL, NULL, 1767614460000, NULL, NULL, 0, NULL, 'Waiting for the other native job in this source project.', NULL, NULL, NULL, NULL, 1767614400000, NULL, NULL, 1767614400000, NULL, 5, NULL, NULL, 0, 0, NULL, 0, NULL, NULL, NULL);
INSERT INTO "runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "cost_upper_bound", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "labels", "disk", "started_at", "ended_at", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "workspace", "fetch_group") VALUES ('run-parked-approval', 'agent-fixture', 'rev-agent', 'parked', 2, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL, 1767614400000, NULL, NULL, 1767614400000, NULL, 4, NULL, NULL, 0, 0, NULL, 0, NULL, NULL, NULL);
INSERT INTO "runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "cost_upper_bound", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "labels", "disk", "started_at", "ended_at", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "workspace", "fetch_group") VALUES ('run-parked-budget', 'agent-fixture', 'rev-agent', 'parked', 2, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL, 1767614400000, NULL, NULL, 1767614400000, NULL, 4, NULL, NULL, 0, 0, NULL, 0, NULL, NULL, NULL);
INSERT INTO "runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "cost_upper_bound", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "labels", "disk", "started_at", "ended_at", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "workspace", "fetch_group") VALUES ('run-parked-pause', 'flow-fixture', 'rev-flow', 'parked', 2, NULL, NULL, NULL, NULL, NULL, 0, NULL, 'Paused.', NULL, NULL, NULL, NULL, 1767614400000, NULL, NULL, 1767614400000, NULL, 5, NULL, NULL, 0, 0, NULL, 0, NULL, NULL, NULL);
INSERT INTO "runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "cost_upper_bound", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "labels", "disk", "started_at", "ended_at", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "workspace", "fetch_group") VALUES ('run-parked-question', 'agent-fixture', 'rev-agent', 'parked', 2, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL, 1767614400000, NULL, NULL, 1767614400000, NULL, 4, NULL, NULL, 0, 0, NULL, 0, NULL, NULL, NULL);
INSERT INTO "runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "cost_upper_bound", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "labels", "disk", "started_at", "ended_at", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "workspace", "fetch_group") VALUES ('run-person-stopped', 'agent-fixture', 'rev-agent', 'stopped', 2, NULL, NULL, NULL, NULL, NULL, 0, NULL, 'Stopped by the person.', 'stopped', NULL, NULL, NULL, 1767614400000, NULL, NULL, 1767614400000, 1767614400000, 6, NULL, NULL, 0, 0, NULL, 0, NULL, NULL, NULL);
INSERT INTO "runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "cost_upper_bound", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "labels", "disk", "started_at", "ended_at", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "workspace", "fetch_group") VALUES ('run-purged', 'agent-fixture', 'rev-agent', 'ended', 2, NULL, NULL, NULL, NULL, 0.01, 0, '{"purged":{"meters":{},"spend":{"usd":0.01},"learning":null}}', NULL, 'completed', NULL, NULL, NULL, 1767614400000, NULL, NULL, 1767614400000, 1767614400000, 5, NULL, NULL, 5, 0, NULL, 0, 1767614400000, NULL, NULL);
INSERT INTO "runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "cost_upper_bound", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "labels", "disk", "started_at", "ended_at", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "workspace", "fetch_group") VALUES ('run-queued', 'agent-fixture', 'rev-agent', 'queued', 0, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 1767614400000, NULL, 1, NULL, NULL, 0, 0, NULL, 0, NULL, NULL, NULL);
INSERT INTO "runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "cost_upper_bound", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "labels", "disk", "started_at", "ended_at", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "workspace", "fetch_group") VALUES ('run-reopened', 'agent-fixture', 'rev-agent', 'running', 2, NULL, NULL, NULL, NULL, 0.01, 0, NULL, NULL, NULL, NULL, NULL, NULL, 1767614400000, NULL, NULL, 1767614400000, NULL, 6, NULL, NULL, 0, 0, NULL, 0, NULL, NULL, NULL);
INSERT INTO "runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "cost_upper_bound", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "labels", "disk", "started_at", "ended_at", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags", "purged_at", "workspace", "fetch_group") VALUES ('run-workflow', 'flow-fixture', 'rev-flow', 'queued', 0, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 1767614400000, NULL, 1, NULL, NULL, 0, 0, NULL, 0, NULL, NULL, NULL);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('agent.purging.fixture-removed', 'true', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('agent.run_learning.agent-fixture.run-completed', '{"run":"run-completed","at":1767614400000}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('agent_computer:agent-fixture', '{"provider":"docker","kind":"desktop","id":"fixture-computer","state":"kept"}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('approvers', '{"approvers":[]}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('archil', '{"diskId":"dsk-0000000000000001","region":"us-east-1","s3Url":"https://s3.example.test"}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('archil.agent.agent-fixture', '{"diskId":"dsk-0000000000000001"}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('archil.run.run-queued', '{"diskId":"dsk-0000000000000002"}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('archil.workspace-disk', '{"diskId":"dsk-0000000000000003"}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('browser_hold:run-held-person', '{"session":"browser-1","at":"2026-01-05T12:00:01.000Z","epoch":1}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('browser_wait_ended:run-parked-question', '{"at":"2026-01-05T12:00:02.000Z","why":"The fixture browser closed."}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('claude_login', '{"enabled":false}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('computer_kept:run-parked-budget', '{"provider":"docker","kind":"desktop","id":"fixture-parked","epoch":1,"until":1767614460000}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('harness-keys', '{"v":1,"rows":{}}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('idempotency.at_work.fixture.start', '1767614400000', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('learning.reset-at.agent-fixture', '{"at":1767614400000}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('learning_ask:fixture', '{"event_id":"fixture","run_id":"run-completed","at":"2026-01-05T12:00:00.000Z"}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('learning_judge', '{"v":1,"judged":[],"relay":[]}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('mcp.api_only_origins', '{"origins":["https://tools.example.test"]}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('mcp.composio-account/fixture-mcp', '{"of":1767614400000,"state":"disconnected","checked_at":"2026-01-05T12:00:00.000Z"}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('mcp.composio/fixture-mcp', '{"of":1767614400000,"toolkit":"fixture"}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('mcp.private_oauth_hosts', '{"hosts":["tools.example.test"]}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('mcp.server_own', '{"own":["fixture-mcp"]}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('mcp.source/fixture-mcp', '{"of":1767614400000,"by":"fixture"}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('model_gateway', '{"base_url":"https://models.example.test"}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('native.remote.command.fixture', '{"connector_id":"fixture","command_id":"fixture","target_id":"fixture","state":"complete","batches":[]}', 'fixture', 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('native.remote.enrollment.9283119b9008dfb1ff527cbbdc2ba455ab3b9ee1328162185c61069f2bb73ca2', '{"expires":1767614460000,"label":"Fixture machine"}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('native.remote.target.fixture.fixture', '{"target_id":"fixture","agent_id":"native-fixture","name":"Fixture","target":{"runtime":"claude-code","project":"/fixture/project","selector":{"kind":"project"},"machine_id":"fixture-machine","version":null,"model":null,"fingerprint":"fixture-fingerprint","configuration":[],"skills":[],"mcp_servers":[],"issues":[],"state":"ready","connected":true,"verified_at":"2026-01-05T12:00:00.000Z","capabilities":{"launch":true,"learning":false,"workflows":false,"approval":"native","usage":true}}}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('run_listing_folders', '{}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('run_listing_keys', '{}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('sdk-run:run-imported', '{"run_id":"run-imported","batches":[]}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('server.data_root', '{"v":1,"id":"fixture-data"}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('server.run_env', '{"v":1,"names":[]}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('server_id', '"fixture-server"', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('source-sync.checkpoint.native-fixture.6ac15aaecb867e46fbc573c274a162a6e6a9cdd863fc43f5daf6b53e2d153518', '{"run_id":"run-native","entry_id":null,"attempt_epoch":1,"status":"uncertain"}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('source-sync.tool.native-fixture.bc0fbae597b44dd679d4568df8753ee7f22badab386d06dbd638986d539e3f93', '{"requirement":"b94a7c11136831b216ecdde5f5d7105223dba64cb588bd62679eb11fbf1c5c9e","server":"fixture-mcp","stamp":{"url":"https://tools.example.test/mcp","auth":"none","credential":null,"sealedHash":null,"tools":"4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945"}}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('suggestions.item.fixture', '{"id":"fixture","status":"dismissed"}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('suggestions.scan.example/fixture', '{"at":"2026-01-05T12:00:00.000Z","items":[]}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('tool-key-checks', '{"v":1,"checks":{},"seals":{}}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('tool-settings', '{"web_search":{"provider":"off"}}', NULL, 1767614400000);
INSERT INTO "settings" ("key", "value", "connector_id", "updated_at") VALUES ('webhook-out', '{"enabled":false}', NULL, 1767614400000);
INSERT INTO "store_meta" ("singleton", "schema_version", "flushes", "ledger_backfilled", "ledger_rerecorded") VALUES (1, 18, 1, 1, 1);
DELETE FROM "sqlite_sequence";
INSERT INTO "sqlite_sequence" ("name", "seq") VALUES ('run_changes', 19);
CREATE INDEX agents_by_workspace ON agents (workspace, created_at);
CREATE UNIQUE INDEX agents_external ON agents (external_ref) WHERE external_ref IS NOT NULL;
CREATE INDEX channel_attempts_by_channel ON channel_attempts (channel, seq);
CREATE INDEX channel_posts_by_run ON channel_posts (run_id);
CREATE INDEX channel_posts_due ON channel_posts (state, next_at);
CREATE INDEX commands_by_run ON commands (run_id, id);
CREATE UNIQUE INDEX commands_one_answer ON commands (run_id, json_extract(body, '$.approval')) WHERE kind IN ('approve', 'deny') AND refused IS NULL;
CREATE INDEX commands_untaken ON commands (run_id) WHERE taken_at IS NULL;
CREATE INDEX computer_intervals_run ON computer_intervals (run_id, started_at);
CREATE INDEX hand_backs_at ON hand_backs (at);
CREATE INDEX hand_backs_run ON hand_backs (run_id);
CREATE UNIQUE INDEX imported_templates_in_workspace ON imported_templates (workspace, id) WHERE workspace IS NOT NULL;
CREATE UNIQUE INDEX imported_templates_of_none ON imported_templates (id) WHERE workspace IS NULL;
CREATE INDEX learning_items_run ON learning_items (by_run);
CREATE INDEX learning_items_version ON learning_items (agent_id, version);
CREATE INDEX learning_ledger_agent ON learning_ledger (agent_id);
CREATE INDEX learning_ledger_by_hand ON learning_ledger (agent_id, path, started_at, run_id);
CREATE INDEX learning_proposals_by_agent ON learning_proposals (agent_id, created_at DESC);
CREATE INDEX learning_proposals_by_learning_run ON learning_proposals (learning_run_id) WHERE learning_run_id IS NOT NULL;
CREATE INDEX learning_records_run ON learning_records (run_id);
CREATE UNIQUE INDEX learning_saves_id ON learning_saves (agent_id, id);
CREATE UNIQUE INDEX learning_saves_merge ON learning_saves (agent_id, merge_key);
CREATE INDEX learning_saves_run ON learning_saves (by_run);
CREATE INDEX learning_spend_agent ON learning_spend (agent_id);
CREATE INDEX learning_spend_of_run ON learning_spend (of_run) WHERE of_run IS NOT NULL;
CREATE INDEX pi_conversations_by_owner_conversation ON pi_conversations (run_id, owner_conversation_id, id);
CREATE INDEX pi_conversations_by_owner_task ON pi_conversations (run_id, owner_task_id, id);
CREATE INDEX pi_document_revisions_by_kind ON pi_document_revisions (run_id, document_id, kind, seq DESC);
CREATE INDEX pi_documents_by_address
    ON pi_documents (run_id, kind, scope_kind, owner_id, family, key_value, created_at DESC, retired_at);
CREATE INDEX pi_documents_by_scope ON pi_documents (run_id, scope_kind, owner_id, id);
CREATE INDEX pi_documents_by_scope_kind ON pi_documents (run_id, scope_kind, owner_id, kind, id);
CREATE INDEX pi_entries_by_conversation ON pi_entries (run_id, conversation_id, id DESC);
CREATE INDEX pi_entry_heads_by_conversation ON pi_entries (run_id, conversation_id, id DESC) WHERE head IS NOT NULL;
CREATE INDEX pi_submissions_by_conversation ON pi_submissions (run_id, conversation_id, id);
CREATE INDEX pi_submissions_by_request ON pi_submissions (run_id, conversation_id, request_id);
CREATE INDEX pi_submissions_by_seq ON pi_submissions (run_id, seq);
CREATE INDEX pi_submissions_by_status ON pi_submissions (run_id, status, id);
CREATE INDEX pi_tasks_by_abort_requested ON pi_tasks (run_id, abort_requested, id);
CREATE INDEX pi_tasks_by_background ON pi_tasks (run_id, background, id);
CREATE INDEX pi_tasks_by_conversation ON pi_tasks (run_id, conversation_id, id);
CREATE INDEX pi_tasks_by_kind ON pi_tasks (run_id, kind, id);
CREATE INDEX pi_tasks_by_seq ON pi_tasks (run_id, seq);
CREATE INDEX pi_tasks_by_status ON pi_tasks (run_id, status, id);
CREATE INDEX revisions_by_agent ON revisions (agent_id, created_at);
CREATE UNIQUE INDEX revisions_external_version ON revisions (agent_id, external_version) WHERE external_version IS NOT NULL;
CREATE INDEX runs_by_agent ON runs (agent_id, started_at);
CREATE INDEX runs_by_list_status ON runs (list_status, started_at);
CREATE INDEX runs_by_revision ON runs (revision_id, started_at);
CREATE INDEX runs_by_workspace ON runs (workspace, started_at);
CREATE INDEX runs_claimable ON runs (state, started_at);
CREATE UNIQUE INDEX runs_import ON runs (json_extract(imported_from, '$.source'), json_extract(imported_from, '$.session')) WHERE imported_from IS NOT NULL;
CREATE INDEX runs_listing_behind ON runs (started_at) WHERE listing_mark < list_mark;
CREATE INDEX runs_listing_flagged ON runs (agent_id) WHERE listing_flags <> 0;
CREATE INDEX runs_listing_live ON runs (started_at) WHERE listing_live = 1;
CREATE INDEX runs_listing_until ON runs (listing_until) WHERE listing_until IS NOT NULL;
CREATE INDEX settings_native_commands ON settings (connector_id, key) WHERE key >= 'native.remote.command.' AND key < 'native.remote.command/';
CREATE INDEX sign_in_tombstones_by_agent ON sign_in_tombstones (agent_id, id);
CREATE INDEX trigger_firings_recent ON trigger_firings (trigger_id, at DESC);
CREATE INDEX trigger_firings_retry ON trigger_firings (status, retry_at);
CREATE INDEX triggers_due ON triggers (enabled, next_at);
CREATE TRIGGER commands_list_moved AFTER INSERT ON commands
    BEGIN
      UPDATE runs SET list_mark = list_mark + 1 WHERE id = NEW.run_id;
    END;
CREATE TRIGGER commands_list_settled AFTER UPDATE OF taken_at, refused ON commands
    BEGIN
      UPDATE runs SET list_mark = list_mark + 1 WHERE id = NEW.run_id;
    END;
CREATE TRIGGER learning_list_changed AFTER UPDATE ON learning_proposals
    BEGIN
      UPDATE runs SET list_mark = list_mark + 1 WHERE id = NEW.run_id;
    END;
CREATE TRIGGER learning_list_moved AFTER INSERT ON learning_proposals
    BEGIN
      UPDATE runs SET list_mark = list_mark + 1 WHERE id = NEW.run_id;
    END;
CREATE TRIGGER run_launch_census_erased AFTER UPDATE OF sealed ON run_launch
  WHEN OLD.sealed IS NOT NULL AND NEW.sealed IS NULL AND OLD.census IS NULL AND NEW.census IS NULL
  BEGIN UPDATE run_launch SET census = '"unscanned"' WHERE run_id = NEW.run_id; END;
CREATE TRIGGER runs_changed AFTER UPDATE OF state, runner ON runs
    WHEN (OLD.state IS NOT NEW.state OR OLD.runner IS NOT NEW.runner)
      AND (NEW.state IN ('ended', 'stopped', 'failed', 'parked') OR (NEW.state = 'running' AND NEW.runner IS NULL))
    BEGIN
      INSERT INTO run_changes (run_id, state, ended_at, epoch, runner) VALUES (NEW.id, NEW.state, NEW.ended_at, NEW.epoch, NEW.runner);
    END;
CREATE TRIGGER runs_list_moved AFTER UPDATE OF state, epoch, runner, cost_usd, cost_upper_bound, metrics, summary, outcome, imported_from, sign_in_handed, labels, ended_at ON runs
    BEGIN
      UPDATE runs SET list_mark = list_mark + 1, list_status = CASE
    WHEN state = 'ended' THEN 'completed'
    WHEN state = 'failed' THEN 'failed'
    WHEN state = 'stopped' AND (outcome IS NULL OR outcome <> 'stopped' OR imported_from IS NOT NULL
      OR (SELECT kind FROM revisions WHERE revisions.id = runs.revision_id) <> 'agentic') THEN 'cancelled'
    ELSE NULL END WHERE id = NEW.id;
    END;
CREATE TRIGGER runs_list_parent AFTER UPDATE OF list_mark ON runs
    WHEN substr(NEW.id, 1, 6) = 'audit.' OR EXISTS (SELECT 1 FROM learning_proposals WHERE learning_run_id = NEW.id)
    BEGIN
      UPDATE runs SET list_mark = list_mark + 1
        WHERE (substr(NEW.id, 1, 6) = 'audit.' AND id = substr(NEW.id, 7)) OR id IN (SELECT run_id FROM learning_proposals WHERE learning_run_id = NEW.id);
    END;
PRAGMA user_version = 0;
COMMIT;
