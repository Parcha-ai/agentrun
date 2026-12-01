---
packages: @parcha/agentrun-serve
kind: fix
---
A run's process now starts with an allowlist of its runner's environment instead of everything except the secrets. It gets agentrun's own settings (`AGENTRUN_*`, `AGENT_MODEL*`, `FAUX_*`), the locale, the computer providers' settings, the variables that the docker CLI, Chrome and adb read, and a short list of named harness and Node settings (`runner/run-env.ts`). Variables a platform sets in every container no longer reach the code a run executes. That covers Northflank's `NF_*`, the Kubernetes API's and every service's link variables (including a service whose name starts with `AGENTRUN_`), `GOOGLE_APPLICATION_CREDENTIALS` and `HOSTNAME`. Variables an operator sets for anything else are cut too. The secrets cut still applies after the allowlist.

The runner's `agentrun-runas` checks, the desktop opener, `ps` and `nvidia-smi` now get an environment of their own instead of the whole server's or runner's. Two lints keep this in place. Every variable the packages read by name must reach a run, be a secret, or be listed as not a run's, with a reason. Every `child_process` call must pass an `env`, apart from a short list of calls with reasons, and that list can only shrink.
