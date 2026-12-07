PRAGMA foreign_keys = OFF;
BEGIN;
CREATE TABLE agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    current_revision TEXT,
    created_at INTEGER NOT NULL,
    archived_at INTEGER,
    external_ref TEXT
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
CREATE TABLE idempotency (
    scope TEXT NOT NULL,
    key TEXT NOT NULL,
    response TEXT NOT NULL CHECK (response IS NULL OR json_valid(response)),
    at INTEGER NOT NULL,
    PRIMARY KEY (scope, key)
  ) STRICT;
CREATE TABLE imported_templates (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    sha TEXT NOT NULL,
    publisher TEXT NOT NULL,
    files TEXT NOT NULL CHECK (files IS NULL OR json_valid(files)),
    imported_at INTEGER NOT NULL
  ) STRICT;
CREATE TABLE learning (
    agent_id TEXT NOT NULL REFERENCES agents (id),
    key TEXT NOT NULL,
    value TEXT NOT NULL CHECK (value IS NULL OR json_valid(value)),
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (agent_id, key)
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
CREATE TABLE runner_relays (
    runner TEXT PRIMARY KEY,
    incarnation TEXT NOT NULL,
    host TEXT NOT NULL,
    port INTEGER NOT NULL,
    seen_at INTEGER NOT NULL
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
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    -- The run's listing (RUN_LISTING_COLUMNS): what a runs list shows of it, kept on its row so a list reads rows alone.
    list_mark INTEGER NOT NULL DEFAULT 1,
    listing TEXT CHECK (listing IS NULL OR json_valid(listing)),
    list_status TEXT,
    listing_mark INTEGER NOT NULL DEFAULT 0,
    listing_live INTEGER NOT NULL DEFAULT 0 CHECK (listing_live IN (0, 1)),
    listing_until INTEGER,
    listing_flags INTEGER NOT NULL DEFAULT 0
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
    flushes INTEGER NOT NULL DEFAULT 0
  ) STRICT;
CREATE TABLE trigger_conversations (
    trigger_id TEXT NOT NULL REFERENCES triggers (id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    run_id TEXT REFERENCES runs (id),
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
INSERT INTO "agents" ("id", "name", "description", "current_revision", "created_at", "archived_at", "external_ref") VALUES ('agent-old', 'Old', NULL, 'rev-old', 1794301200000, NULL, NULL);
INSERT INTO "revisions" ("id", "agent_id", "parent_id", "kind", "body", "skills", "package", "note", "external_version", "created_at", "mcp_pin", "monid_pin") VALUES ('rev-old', 'agent-old', NULL, 'agentic', '{"instructions":"Answer."}', NULL, NULL, NULL, NULL, 1794301200000, NULL, NULL);
INSERT INTO "run_launch" ("run_id", "body", "sealed", "created_at") VALUES ('run-old', '{"input":{"content":"What is six times seven?"}}', NULL, 1794301200000);
INSERT INTO "runs" ("id", "agent_id", "revision_id", "state", "epoch", "runner", "claimed_until", "wake_at", "backoff_until", "cost_usd", "cost_upper_bound", "metrics", "summary", "outcome", "archived_at", "imported_from", "sign_in_handed", "left_running_at", "labels", "started_at", "ended_at", "list_mark", "listing", "list_status", "listing_mark", "listing_live", "listing_until", "listing_flags") VALUES ('run-old', 'agent-old', 'rev-old', 'queued', 0, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 1794301200000, NULL, 1, NULL, NULL, 0, 0, NULL, 0);
INSERT INTO "store_meta" ("singleton", "schema_version", "flushes") VALUES (1, 13, 1);
DELETE FROM "sqlite_sequence";
CREATE UNIQUE INDEX agents_external ON agents (external_ref) WHERE external_ref IS NOT NULL;
CREATE INDEX channel_attempts_by_channel ON channel_attempts (channel, seq);
CREATE INDEX channel_posts_by_run ON channel_posts (run_id);
CREATE INDEX channel_posts_due ON channel_posts (state, next_at);
CREATE INDEX commands_by_run ON commands (run_id, id);
CREATE UNIQUE INDEX commands_one_answer ON commands (run_id, json_extract(body, '$.approval')) WHERE kind IN ('approve', 'deny') AND refused IS NULL;
CREATE INDEX commands_untaken ON commands (run_id) WHERE taken_at IS NULL;
CREATE INDEX learning_proposals_by_agent ON learning_proposals (agent_id, created_at DESC);
CREATE INDEX learning_proposals_by_learning_run ON learning_proposals (learning_run_id) WHERE learning_run_id IS NOT NULL;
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
