---
packages: @parcha/agentrun-serve
kind: fix
---
When the run-user helper's `check` fails, the runner's refusal to claim now quotes the helper's own reason whole, from its error output or else its output, instead of "Command failed" when the reason was only on its output. It names every setting that commonly causes the failure: stripped file capabilities, `no-new-privileges`, or a seccomp profile or LSM (AppArmor, SELinux) that blocks user namespaces. Before, it stated the first two as the cause, even when the helper had said something else.
