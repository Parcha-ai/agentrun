---
packages: @parcha/agentrun-serve
kind: fix
---
A server start no longer rebuilds every failed run's listing when only an environment variable that no error message reads has moved, such as each pod's own `HOSTNAME`. The start now compares the key a refusal would name for each harness and provider, not the whole environment. The first start after this upgrade rebuilds them once. Separately, the held runs of an agent whose learning has no save are no longer rebuilt on every lister pass, which kept the store in a nonstop read and write loop.
