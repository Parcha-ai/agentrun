---
packages: @parcha/agentrun-serve
kind: feature
---
The runner has an entry of its own, `dist/runner/bin.js` (started as `agentrun-serve -- node dist/runner/bin.js --data D`, with the same arguments and exit codes as `agentrun-serve runner`), which loads none of the CLI's server-only top level. `node scripts/bundle-runner.mjs`, run in the serve package after its build, writes code-split, minified bundles of the runner and of a run's own process to `dist/runner-bundle/`; a runner started with `AGENTRUN_RUN_CHILD_BUNDLE=1` starts each run's process from that bundle, and refuses to start, in words, when it is not built. Off by default, and never packed.
The workspace's own packages stay imports unless `--inline-workspace` is given, since a module loaded by path at run time must share their state. Measured in a 2 GB, 1 vCPU user scope on the faux model, three run processes idle after their imports: 145 MiB private dirty memory each from the build's files, 105 from the default bundle, 65 with `--inline-workspace` (278 modules in place of 2,156, half the V8 heap).
