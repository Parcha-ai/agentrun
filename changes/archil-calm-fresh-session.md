---
packages: @parcha/agentrun-serve
kind: fix
---
A start's input files are no longer refused because Archil's S3 gateway reset their writes with `NGHTTP2_ENHANCE_YOUR_CALM`. The SDK sent every try of a write, its own and the server's, on the one HTTP/2 session the gateway had told to calm down, so each file failed the same way until the start's deadline, and the start was refused with "Try again in a minute". Now:
- The disk's object calls go on an HTTP/2 session the server owns. A call that fails with a stream or session error or a GOAWAY drops that session, so the next try, the SDK's own included, opens a new one.
- The server's tries of a failed write wait 1 s, doubling, at most 16 s, with jitter (half of each step, plus a random part of the other half). The start's 45 s deadline still bounds them.
- A write over 16 MiB stays a multipart upload, with its parts now sent one at a time instead of four at once.
- A file whose copy fails on every try until the deadline refuses the start in words that name it and its tries (`the file "inputs/…" couldn't be written after 6 tries in 38 s: Archil didn't answer: …`), without "Try again in a minute".
- A refused start's removal of its folder is retried on the same backoff for up to 20 s, before the start's run id is free again. A start refused at its deadline frees its run id with the refusal, so its removal, which runs once the writes still in flight settle, is tried once, as before: a later start of the same id may have placed its files there. A folder that still can't be removed is logged on the runner log as `run <id> files: left: the run's folder agents/<agent>/runs/<id> on Archil disk <disk> was not removed …`, so a later sweep can find it. Each try's own log line names the run and redacts the account key, as does the line of a start's failed read of an upload's bytes or write of its marks, which named no run before.
