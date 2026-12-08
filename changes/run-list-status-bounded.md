---
packages: @parcha/agentrun-serve
kind: fix
---
A status-filtered run list builds only the runs still going whose listing is behind, as far as its page reaches. It no longer falls back to building every run in scope from its journal when a busy run's listing stays behind, which held the store's pool for seconds to minutes on a store with a long history.
