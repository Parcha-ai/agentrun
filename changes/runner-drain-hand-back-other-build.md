---
packages: @parcha/agentrun-serve
kind: fix
---
A run that a runner hands back as it drains now goes to a runner of another build when one is there. During a roll, the old runners are stopped one at a time, and one not yet stopped used to take the run and be drained in turn, so a run could restart once per old runner. A runner of the drained claim's build now leaves the run for up to two minutes while a runner of another build is live and claiming. With no other build there (one build, a restart or a scale-down), or once the two minutes pass, any runner takes it at once as before, and a run with a stop or cancel waiting is never held. Each claim now records its runner's build. The change takes effect from the roll after the one that ships it, and a roll that keeps the same build still restarts a drained run on the next runner.

Migration `0047_run_attempts_version.sql` (expand).
