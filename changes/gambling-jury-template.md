---
packages: @parcha/agentrun-serve
kind: feature
---
A bundled `gambling-jury` template: a workflow package that asks four decision models at once (Jev and three OpenRouter decision models) whether a card payment is for gambling. A code node takes the mean and the spread of their probabilities; when they agree the answer is automatic, otherwise a person decides and sees all four votes. The agreement band (`max_spread`, `yes_at`, `no_below`) is set at apply. It names `OPENROUTER_API_KEY` in its `secrets`. A test chooses each juror's vote and checks agreement both ways, a split jury and a widened band.
