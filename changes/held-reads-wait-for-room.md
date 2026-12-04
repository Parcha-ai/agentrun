---
packages: @parcha/agentrun-serve
kind: fix
---
A journal read whose answer is pulled in pieces no longer ends its run for good when the runner already holds too many such answers. Before, a read past the 256 MiB a run's answers may come to at once failed as `FrameTooLarge`, the same as a record too large to ever read, so the run ended as `frame-too-large`. Now the read waits for room: answers are let go once they are pulled or after 60 seconds idle. A runner also caps the answers it holds for all its runs at once (`RUNNER_READ_MAX`, 1 GiB, four reads of the per-run maximum), and a read waits for that room in the same way. A read still without room after 120 seconds fails as `ReadsBusy`. Because that failure ends the run's Session, the claim ends interrupted: the run stays running and its next claim reads again. A single record larger than 256 MiB still fails the run for good, because every read of it would fail.
