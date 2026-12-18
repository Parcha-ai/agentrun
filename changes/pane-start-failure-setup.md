---
packages: @parcha/agentrun-serve
kind: fix
---
EXPERIMENTAL: a pane whose CLI fails to start, before its session exists (its jail fails its probe, or its CLI never answers its initialize), now fails classed `setup` (`details.reason`): what the run needs before its harness starts. Before, it was classed `harness_error` and served with the run's model (`details.model`), so the run read as an error from its model, though no model was called. A failure with a class of its own (a missing sign-in, a harness not installed, a store that would not answer) keeps it. A pane whose CLI could not be fetched or installed keeps `harness_install`, and an error from the CLI or its model once its session runs keeps `harness_error`.
