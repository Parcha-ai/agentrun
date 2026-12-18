---
packages: @parcha/agentrun-import
kind: fix
---
Codex forks that copy the same history their parent never wrote no longer count it once per copy. Two subagents of one parent (Codex 0.144 to 0.153) can each copy a stretch of the parent's history that the parent's own rollout does not hold, so each copy was the only record of it but the other, and the import counted both. A copied request now counts once per root thread: a fork's leading usages are keyed by the root of its `forked_from` chain and the token_count as Codex wrote it (its counts, running total and rate limits, which a copy repeats verbatim), and a key an earlier rollout already holds is a copy. The earliest rollout keeps the request, as rollouts are read in the order of their start time. Usage under different roots is never shared, and once a fork counts a usage of its own, no later one is taken for a sibling's copy. A fork read from a cache written by an earlier version is read again from its start once.
