---
packages: @parcha/agentrun-serve
kind: breaking
---
EXPERIMENTAL workspace disk imports now take a `move_id` and one `part` per call. Select `home`, `workspace` or `run` with a listed `run_id` for its work folder. Send the path in `next` as `cursor` until `done`, then send `close: true` for each source. Use `dry: true` to preview. An absent target is empty in previews and created on write. Check `left_out.wake_set` for an active wake and `run_reason` for a run that was left out. The result reports counts, omissions, conflicts and a SHA-256 comparison. Imports preserve links, empty folders, times and ordinary modes. They require same-region disk exec with both agent folders mounted. Retry an unknown result with the same move and cursor.
