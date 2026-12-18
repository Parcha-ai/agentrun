---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
Secret hook: with `AGENTRUN_SECRET_HOOK_URL` and `AGENTRUN_SECRET_HOOK_SECRET` set on the server and its runners, a run's 1Password references are resolved by the host behind the hook, per run, its agent and its claim's epoch, and the install reads no 1Password token of its own (host-keys mode). Each ask is a Standard Webhooks POST (`{kind: "secret_values", event_id, run_id, agent_id, claim_epoch, purpose, names, refs}`) answered with values only (`{values, refs, mask, refused}`); a 5xx or no answer within 10 s is tried once more after 1 s, and a value holding a 1Password service account token or shaped like a model provider's key is refused.
- A server or runner started with the hook and `OP_SERVICE_ACCOUNT_TOKEN` both set stops at its start, naming the variable.
- In host-keys mode the 1Password row in Settings reports `source: "host"`, and saving a 1Password token or the pane grants (Settings, `agentrun-serve secrets connect 1password`) is refused with 409 `host_managed`. Removing a token saved earlier (`DELETE`, `agentrun-serve secrets disconnect 1password`) still works; until then it stays sealed and unread. The console shows the row as kept by the host, with Remove and no Paste.
- A retry of an ask the host already answered (409 `replayed`) is final, in its own words.
