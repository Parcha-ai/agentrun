---
packages: @parcha/agentrun
kind: fix
---
Fixed `capture_setup` commands that arrive before the connector daemon's periodic poll has ingested an active local session. When no authorized session target with a valid project directory is cached yet, the daemon now runs on-demand session discovery for that harness within local selections (and falls back to an authorized `--subscribe-project` directory when no recent session file is present) instead of returning a completed empty bundle with `project_name: null`, `instruction_files: []`, and `skills: []`. If no session or valid project directory exists locally, `capture_setup` now completes with `status: "failed"` and a retryable error message.
