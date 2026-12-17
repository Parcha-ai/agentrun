-- index: concurrent
CREATE INDEX CONCURRENTLY IF NOT EXISTS agent_named_panes_by_run ON agent_named_panes (run_id);
