---
packages: @parcha/agentrun-serve
kind: feature
---
`agentrun serve` takes `--faux-parallel MODULE` and `--faux-openrouter MODULE`, with `--faux` only. Like `--faux-jev`, they swap in the named module's fetch for Parallel's and OpenRouter's APIs. An offline demo or QA boot can then run a workflow whose decisions use Parallel or OpenRouter without sending anything to either provider. The server already supported these fakes in-process (`fauxParallel`, `fauxOpenrouter`); the CLI had no way to set them. Each flag given without `--faux` is refused with exit code 2.
