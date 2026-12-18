---
packages: @parcha/agentrun-import
kind: fix
---
A Codex fork of a fork no longer counts its root thread's history twice. Some subagents of subagents (Codex 0.144 to 0.153) copy the root thread's history, which their direct parent's rollout never wrote, so matching the copy against the parent alone found nothing and the import counted those requests in both places. A fork's copy is now matched against each of its ancestors' rollouts, up to eight, and a run of usages counts once, where the ancestor that wrote it is read. A copy whose ancestors' rollouts are not under the home still counts, as before: nothing else counts it. A fork read from a cache written by an earlier version is read again from its start once.
