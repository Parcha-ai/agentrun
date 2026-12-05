---
packages: @parcha/agentrun-serve
kind: feature
---
A template package may ship samples: files in `samples/`, each named by a sample in agent.md's `samples` (`{name, title, files, input}`, 1 to 20 samples, 1 to 20 files each) with the input a run on them takes, each file attached landing at `inputs/<file>`. A sample's input is checked against the package's input (a workflow package's: its workflow's), each file it names must be there, and a file no sample names is refused. The files sit outside the agent's bytes, as `evals/` does, at most 8 MiB each and 32 MiB in all. `GET /v2/templates` and a template's read list each sample with its files' sizes, and an upload keeps them.
