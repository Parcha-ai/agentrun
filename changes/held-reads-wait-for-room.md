---
packages: @parcha/agentrun-serve
kind: fix
---
A journal read whose answer is pulled in pieces no longer ends its run for good when the runner already holds too many such answers.

Before, a read that would take a run's held answers past 256 MiB failed as `FrameTooLarge`, the same as a record too large to ever read, so the run ended as `frame-too-large`. Now the read waits for room. Answers are let go once they are pulled, or after 60 seconds with no piece asked for.

A runner also caps the answers it holds for all its runs at once with `RUNNER_READ_MAX`, 1 GiB, which is four reads of the per-run maximum. A read waits for that room in the same way. A read reserves its room in the same step that finds it, so two reads never take the same room. The answers waiting for room are already serialized, so they count against a second runner-wide budget of the same size. A read that would go past that budget is refused at once instead of waiting.

A read still without room after 120 seconds fails as `ReadsBusy`. The claim then ends, and the run is claimed again with the interrupted backoff. After five such claims in a row on one runner, the run fails with code `reads-busy`, in words.

A single record larger than 256 MiB still fails the run for good, because every read of it would fail.
