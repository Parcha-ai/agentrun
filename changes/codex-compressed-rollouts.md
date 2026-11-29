---
packages: @parcha/agentrun-import, @parcha/agentrun-serve
kind: fix
---
The Codex reader reads rollouts Codex compressed. Codex 0.172 compresses older rollouts to `rollout-*.jsonl.zst`, and the reader listed only `rollout-*.jsonl`, so import, `--known-answer` and Wrapped left those sessions out without a word. A compressed rollout now reads as its plain one, decompressed as it is read (never held whole), so memory does not grow with the file. A thread with both files (while Codex compresses it) counts once, as its plain rollout. A subagent's or a fork's parent is found compressed. A `.zst` that does not decompress (cut short, junk after its frame, not zstd), or that decompresses to more than 1024 times its size (64 MiB at least), counts as a file that could not be read (`unread_files` on `GET /v2/wrapped`), never as an empty session. It uses `node:zlib`'s zstd, marked experimental in Node 24 (no runtime warning); no new dependency.
