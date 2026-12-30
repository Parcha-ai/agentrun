---
packages: @parcha/agentrun-serve
kind: feature
---
The runner can copy a run's files to and from a machine's own disk, for a run on a sandbox somebody else made. Nothing starts such a run yet. What the run was given (`inputs/`) goes in, and what the agent puts in `outputs/` comes out, so it can be opened with no machine running. The machine is not trusted: only regular files come out, never a link or a pipe, under names the runner checks, at most 200 files of up to 64 MB each and 256 MB in all for one run, and one copy takes two minutes at most. The smallest files are copied first, and a file that grows while it is read is tried again after the others, so one big or growing file does not keep the rest from being saved. A file left out is named with the reason, and never fails the run.
