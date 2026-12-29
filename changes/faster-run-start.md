---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: feature
---
A run starts sooner. The image keeps the compiled code of a run's process beside the runner's bundle (`scripts/compile-runner.mjs`, `dist/runner-bundle/compiled/`), owned by root, and a runner whose runs have users of their own hands it to each run's process, which reads it in place of compiling the same files at every start. Node checks each entry against its file, so a changed file is compiled again. Runs that share the server's user (`AGENTRUN_RUN_USER=same`) and a runner started from the package's own files compile as before.
The runner begins its check of a Claude Code or Codex install as the run's process starts, not when the process asks for it; the process's own check still comes last.
A sandbox made at a run's first command is read back from its provider while its own start checks finish. The provider's answer is waited for before any file of the run goes in. New in `@parcha/agentrun-computer`: `CreateContext.attachAhead` asks a provider's `create` to begin that read, and `CreatedComputer.attached` is its answer.
