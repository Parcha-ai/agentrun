---
packages: @parcha/agentrun-serve
kind: fix
---
A failed run's error now serves the class its end kept (`details.reason`, with `model` and `status` beside a `model_error` or `harness_error`) even when its words read as one of the runner's own end sentences. Before, a run whose provider or harness failed in words starting like a runner's store-fault end served `platform`. The class is read from the runner's words only when the end kept none, as for a run whose journal refused its end.
