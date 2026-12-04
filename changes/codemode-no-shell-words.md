---
packages: @parcha/agentrun-serve
kind: feature
---
`codemode`'s description tells a run with no shell what a script is for. On a run with no `bash` among its tools and no computer bound to its scripts (a run with no computer), it says the script is where the run computes: reshaping JSON and CSV, sums and groups, dates and percentages, parsing text, or calling a tool once per item of a list. Where `read` and `write` are among the run's tools, it says a script reads and writes the run's folder through `tools.read` and `tools.write`, in place of "no files of its own". Nothing new runs: the script has the same engine, tools and gate as before.
